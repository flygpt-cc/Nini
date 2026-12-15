#!/usr/bin/env node
/**
 * T651 — 修复前必红的证据（只读，不进测试链）。
 *
 *   node apps/web/scripts/local-search-red.mjs
 *
 * 做法：把 **HEAD 的 `packages/nini-client-data/src`**（本卡改动之前的包）解出来
 * 编译成一份真实可跑的包，然后跑本卡新增的两条断言。HEAD 的代码当然会失败——
 * 这不是「假装红」，而是同一份断言跑在旧实现上的真实结果：
 *
 *   1. **离线命中**：HEAD 的 `createLocalWebLayer` 没有 `search()`，
 *      capability 也读不到 ⇒ UI 的本地搜索 `localSearch` 只能是 `null`
 *      （0 条命中）。新实现里第一条用例是绿的。
 *   2. **预算超限降级**：HEAD 的 `onDemand` 超预算时 `search()` 直接
 *      `unsupported`（`on-demand-budget-exceeded`），不是「停在段边界 + 关键字
 *      扫描」。新实现里返回 `ok` + `degraded_scan` 且扫描仍能命中。
 *
 * 需要 `node:sqlite`（Node ≥ 22.5）；旧 Node skip。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';

installWatchdog();

const here = path.dirname(new URL(import.meta.url).pathname);
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

function hasNodeSqlite() {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

if (!hasNodeSqlite()) {
  console.log('SKIP: node:sqlite is not available on this Node (≥ 22.5 required).');
  process.exit(0);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-t651-red-'));
const outDir = path.join(tmp, 'build');

/** HEAD's package source, extracted read-only (nothing in the worktree changes). */
execFileSync('sh', [
  '-c',
  `git -C ${JSON.stringify(repoRoot)} archive HEAD packages/nini-client-data/src | tar -x -C ${JSON.stringify(tmp)}`,
]);

execFileSync(
  tscBin,
  [
    path.join(tmp, 'packages/nini-client-data/src/index.ts'),
    path.join(tmp, 'packages/nini-client-data/src/entries/sqlite-node.ts'),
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

const core = await import(pathToFileURL(path.join(outDir, 'index.js')).href);
const sqlite = await import(pathToFileURL(path.join(outDir, 'entries/sqlite-node.js')).href);
const { createLocalWebLayer, SqliteStorage, NodeSqlExecutor } = { ...core, ...sqlite };

const NOW = '2026-12-11T00:00:00.000Z';
const SESSION = 'ses_red';

function conversation(id, texts) {
  return {
    session: {
      id,
      title: `会话 ${id}`,
      cwd: null,
      model: null,
      status: 'idle',
      created_at: NOW,
      updated_at: NOW,
      pinned_at: null,
      queue_len: 0,
    },
    messages: texts.map((_, index) => ({
      id: `msg_${id}_${index}`,
      session_id: id,
      role: 'user',
      created_at: NOW,
    })),
    parts: texts.map((text, index) => ({
      id: `prt_${id}_${index}`,
      message_id: `msg_${id}_${index}`,
      session_id: id,
      type: 'text',
      part_seq: index,
      text,
    })),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, probe, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

async function openHead({ indexFootprint } = {}) {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const storage = new SqliteStorage({
    executor: driver,
    now: () => NOW,
    searchScope: 'onDemand',
    searchIndex: { debounceMs: 0, yieldMs: 0 },
    ...(indexFootprint ? { indexFootprint } : {}),
    onClose: () => driver.close(),
  });
  await storage.open({ server_id: 'srv_red', user_id: 'web', account_key: 'red00001' });
  return { storage, driver };
}

async function indexIdle(storage) {
  await waitFor('the indexer to drain', async () => {
    const stats = await storage.searchIndexStats();
    return stats.search_index_queued_sessions === 0 && stats.search_index_lag_sessions === 0
      ? true
      : null;
  });
}

let failures = 0;
const red = (name, fn) => {
  try {
    fn();
    console.log(`✖ unexpected GREEN: ${name}`);
    failures += 1;
  } catch (error) {
    console.log(`RED (expected): ${name}\n    ${String(error.message).split('\n')[0]}`);
  }
};

/* 1. 离线命中：HEAD 连本地层/本地搜索面都没有（`createLocalWebLayer` 是 T647 起
 *    才有的；本地 search 是 T651）。没有它，离线搜索不可能有命中。 */
{
  red('offline local search answers with no transport', () => {
    assert.equal(
      typeof createLocalWebLayer,
      'function',
      'HEAD exports no local web layer at all — there is no offline search surface',
    );
  });
  console.log(`    HEAD: typeof createLocalWebLayer=${typeof createLocalWebLayer}`);
}

/* 2. 预算超限：HEAD 直接 unsupported，而不是降级扫描 */
{
  const { storage } = await openHead({ indexFootprint: () => 65 * 1024 * 1024 });
  const doc = conversation(SESSION, ['超出预算的会话仍会被关键字扫描命中']).parts[0];
  await storage.for('host0').commitEvents([{ op: 'put', store: 'parts', key: doc.id, doc }], 1);
  await indexIdle(storage);
  const page = await storage.for('host0').search({ text: '关键字扫描命中' });
  red('over budget degrades to a scan page (ok + degraded_scan)', () => {
    assert.equal(page.status, 'ok', `HEAD answered ${page.status}`);
    assert.equal(page.degraded_scan, true);
    assert.equal(page.items.length, 1);
  });
  console.log(`    HEAD: status=${page.status} reason=${page.reason ?? '-'}`);
  await storage.close();
}

rmSync(tmp, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n${failures} expectation(s) unexpectedly passed on HEAD — the red is not real.`);
  process.exit(1);
}
console.log('\nAll probes are RED on HEAD, as expected (T651 fixes them).');
process.exit(0);
