#!/usr/bin/env node
/**
 * T653 — the browser's `StoragePort` choice: wasm SQLite first, IndexedDB second.
 *
 *   node apps/web/scripts/local-storage-switch.test.mjs
 *
 * `src/lib/localBoot.ts` is compiled to CommonJS in a temp dir (the same trick as
 * `local-desktop.test.mjs`) and driven with a fake composition + a fake wasm
 * store, so every branch of the selection is reachable without a browser, a
 * worker or an OPFS file:
 *
 *   1. wasm available → `SqliteStorage` (the package's class), and the IndexedDB
 *      factory is **never called**;
 *   2. wasm `create()` throws (pool refused, wasm missing) → IndexedDB, **one**
 *      warning, the console keeps a local layer;
 *   3. wasm opens but dies on the first statement (the real second-tab path:
 *      `installOpfsSAHPoolVfs` cannot take a pool another worker holds) →
 *      IndexedDB, **one** warning;
 *   4. no Worker / no OPFS → IndexedDB directly, and **no worker is created**
 *      (`create` is never called — the gate is asked before anything boots);
 *   5. neither store exists → `degraded(no-local-store)`, nothing opened;
 *   6. desktop → still Tauri SQLCipher (T648), wasm is not even probed;
 *   7. a **real empty SQLite database** (node:sqlite, the same `SqliteStorage`
 *      the wasm executor is handed) reads as `[]` / `undefined` and reports
 *      `searchCapability === 'fts5'`.
 *
 * (7) is the empty-database half of "switching stores moves no data": the read
 * seam answers 需同步 and the store hydrates — the store-level half is
 * `local-read.test.mjs` B2/B4, which pin `undefined → /snapshot → back-fill`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildPackageWithSqlite,
  loadSqlitePackage,
} from '../../../packages/nini-client-data/scripts/_build-sqlite.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------- build: boot */

const bootOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-switch-'));
execFileSync(
  tscBin,
  [
    path.join(webDir, 'src/lib/localTap.ts'),
    path.join(webDir, 'src/lib/localBoot.ts'),
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    path.join(webDir, 'src/lib/tauriSqlExecutor.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    bootOut,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    // Types are checked by `tsc --noEmit`; only the emitted JS is needed here.
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const boot = await import(pathToFileURL(path.join(bootOut, 'localBoot.js')).href);

/* ---------------------------------------------------------------- fixtures */

const NOW = '2026-12-11T00:00:00.000Z';
/** `sha256Hex` in the fake composition answers 64 × 'a', so this is the key. */
const SCOPE_KEY = 'a'.repeat(16);

/** A `StoragePort` stand-in with the one property the stats read. */
function fakeStorage(kind, { capability, openError = null } = {}) {
  return {
    kind,
    searchCapability: capability ?? (kind === 'indexeddb' ? 'none' : 'fts5'),
    opened: false,
    async open() {
      if (openError) throw openError;
      this.opened = true;
    },
    async close() {
      this.opened = false;
    },
  };
}

/**
 * The composition root, fake in exactly the two places the boot touches:
 * `createLocalWebLayer` (records its options, opens through the injected
 * factory) and `createStorage` (IndexedDB).
 */
function fakeComposition({ indexedDb = true, withSqlite = true } = {}) {
  const calls = { layers: [], indexedDb: [], sqlite: 0, ports: [] };
  return {
    calls,
    module: {
      localDatabaseName: (scope) => `nini-client-${scope.account_key}`,
      createLocalWebLayer(options) {
        calls.layers.push(options);
        const layer = {
          databaseName: `nini-client-${options.scope.account_key}`,
          opened: false,
          status: {
            mode: 'local',
            open: true,
            database_name: `nini-client-${options.scope.account_key}`,
            applied_seq: 0,
            persisted_seq: 0,
          },
          async open() {
            // Exactly what the real layer does first: build the port, then open it.
            const port = options.storage(this.databaseName);
            calls.ports.push(port);
            await port.open();
            this.opened = true;
            return this.status;
          },
          async close() {
            this.opened = false;
            await calls.ports.at(-1)?.close();
          },
          async feed() {
            return 'skipped';
          },
          async readSessions() {
            return [];
          },
          async readSession() {
            return undefined;
          },
          async writeSession() {
            return 0;
          },
          async enqueueWrite() {
            return {};
          },
          async pendingWrites() {
            return [];
          },
          async ackWrite() {
            return {};
          },
          async rejectWrite() {
            return {};
          },
          async settleWrite() {
            return false;
          },
          async replayPending() {
            return { replayed: 0, acked: 0, failed: 0, remaining: 0 };
          },
        };
        return layer;
      },
      createStorage(databaseName) {
        if (!indexedDb) throw new Error('IndexedDB 不该被创建');
        const storage = fakeStorage('indexeddb');
        calls.indexedDb.push({ databaseName, storage });
        return storage;
      },
      ...(withSqlite
        ? {
            async createSqliteStorage() {
              calls.sqlite += 1;
              return fakeStorage('sqlite');
            },
          }
        : {}),
      sha256Hex: () => 'a'.repeat(64),
    },
  };
}

/**
 * The wasm store. `failCreate` = the worker never boots; `failOpen` = it boots
 * and dies on the first statement (a second tab); neither = a healthy store.
 */
function fakeWasm({
  supported = true,
  reasons = [],
  diagnostics = ['not-cross-origin-isolated'],
  failCreate = false,
  failOpen = false,
  version = '3.55.0',
} = {}) {
  const calls = { detect: 0, create: [], version: 0 };
  return {
    calls,
    detect: async () => {
      calls.detect += 1;
      return { supported, reasons, diagnostics };
    },
    create: async (databaseName) => {
      calls.create.push(databaseName);
      if (failCreate) throw new Error('installOpfsSAHPoolVfs: OPFS is unavailable');
      const storage = fakeStorage('sqlite', {
        openError: failOpen ? new Error('sqlite worker crashed: second tab holds the pool') : null,
      });
      return {
        storage,
        version: async () => {
          calls.version += 1;
          return version;
        },
      };
    },
  };
}

/** One boot, torn down afterwards (a running layer is module state). */
async function withBoot(run) {
  try {
    await run();
  } finally {
    await boot.stopLocal();
  }
}

/** `startLocal` deps for a browser that has IndexedDB. */
function browserDeps({ composition, wasm, warnings, ...rest }) {
  return {
    isDesktopRuntime: () => false,
    hasIndexedDb: () => rest.hasIndexedDb ?? true,
    serverId: 'srv-local',
    anchorSeq: 9,
    store: null,
    lifecycle: null,
    now: () => NOW,
    warn: (message, detail) => warnings.push({ message, detail }),
    loadModule: async () => composition.module,
    wasm,
  };
}

/* ======================================= 1. wasm available → SqliteStorage */

test('wasm 可用 → 选 SqliteStorage，IndexedDB 工厂 0 次', async () => {
  const composition = fakeComposition();
  const wasm = fakeWasm();
  const warnings = [];
  await withBoot(async () => {
    const result = await boot.startLocal(browserDeps({ composition, wasm, warnings }));

    assert.equal(result.status, 'running');
    assert.equal(wasm.calls.detect, 1, '先问能力（不创建 worker）');
    assert.deepEqual(
      wasm.calls.create,
      [`nini-client-${SCOPE_KEY}`],
      'executor 拿到的是包自己算出的库名（它同时是 OPFS 文件名）',
    );
    assert.equal(composition.calls.indexedDb.length, 0, 'wasm 能跑就不许碰 IndexedDB');
    assert.equal(composition.calls.ports.at(-1)?.kind, 'sqlite', '打开的是 SQLite 端口');
    assert.deepEqual(warnings, [], '健康启动不 warn');

    const stats = boot.localBootStats();
    assert.equal(stats.storage, 'sqlite');
    assert.equal(stats.searchCapability, 'fts5', '真实能力可上报（T651 的输入）');
    assert.equal(stats.wasm?.supported, true);
    assert.equal(stats.wasm?.used, true);
    assert.equal(stats.wasm?.sqliteVersion, '3.55.0', '版本是量出来的');
    assert.deepEqual(stats.wasm?.diagnostics, ['not-cross-origin-isolated']);
  });
});

/* ============================ 2. wasm create throws → IndexedDB, one warn */

test('wasm 初始化失败 → 选 IndexedDB，只 warn 一次', async () => {
  const composition = fakeComposition();
  const wasm = fakeWasm({ failCreate: true });
  const warnings = [];
  await withBoot(async () => {
    const result = await boot.startLocal(browserDeps({ composition, wasm, warnings }));

    assert.equal(result.status, 'running', 'wasm 坏了也必须有本地层');
    assert.equal(warnings.length, 1, '只 warn 一次');
    assert.match(warnings[0].message, /IndexedDB/);
    assert.equal(composition.calls.indexedDb.length, 1, '回落到 IndexedDB');
    assert.equal(composition.calls.indexedDb[0].databaseName, `nini-client-${SCOPE_KEY}`);
    assert.equal(composition.calls.ports.at(-1)?.kind, 'indexeddb');

    const stats = boot.localBootStats();
    assert.equal(stats.storage, 'indexeddb');
    assert.equal(stats.searchCapability, 'none', 'IndexedDB 没有 FTS5');
    assert.equal(stats.wasm?.supported, true, '环境本来支持，失败的是初始化');
    assert.equal(stats.wasm?.used, false);
    assert.equal(stats.wasm?.sqliteVersion, null);

    // 重连（幂等）不该再 warn：层已经在 IndexedDB 上跑着了。
    const again = await boot.startLocal(browserDeps({ composition, wasm, warnings }));
    assert.equal(again.status, 'running');
    assert.equal(warnings.length, 1, '重复调用不重复 warn');
  });
});

/* ============== 3. wasm boots then dies on the first statement (2nd tab) */

test('wasm 开库时 worker fatal（第二个 tab）→ IndexedDB，只 warn 一次', async () => {
  const composition = fakeComposition();
  const wasm = fakeWasm({ failOpen: true });
  const warnings = [];
  await withBoot(async () => {
    const result = await boot.startLocal(browserDeps({ composition, wasm, warnings }));

    assert.equal(result.status, 'running');
    assert.equal(wasm.calls.create.length, 1, 'create 成功过，死在 open 的第一条语句');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].message, /IndexedDB/);
    // 失败的候选层被关掉（worker 必须被 terminate，否则 pool 锁不释放）
    assert.equal(composition.calls.ports[0]?.opened, false);
    assert.equal(composition.calls.indexedDb.length, 1);
    assert.equal(boot.localBootStats().storage, 'indexeddb');
    assert.equal(boot.localBootStats().wasm?.used, false);
  });
});

/* ================================ 4. no Worker / no OPFS → IndexedDB, no worker */

test('缺 Worker/OPFS → 直接 IndexedDB，不创建 worker', async () => {
  const composition = fakeComposition();
  const wasm = fakeWasm({ supported: false, reasons: ['no-worker', 'no-opfs'], diagnostics: [] });
  const warnings = [];
  await withBoot(async () => {
    const result = await boot.startLocal(browserDeps({ composition, wasm, warnings }));

    assert.equal(result.status, 'running');
    assert.equal(wasm.calls.detect, 1);
    assert.equal(wasm.calls.create.length, 0, '能力不够时连 create 都不该调');
    assert.equal(composition.calls.indexedDb.length, 1);
    assert.deepEqual(warnings, [], '环境不支持是事实，不是故障：不 warn');
    assert.deepEqual(boot.localBootStats().wasm?.reasons, ['no-worker', 'no-opfs']);
    assert.equal(boot.localBootStats().storage, 'indexeddb');
  });
});

/* ============================================ 5. neither store → degraded */

test('两种存储都没有 → degraded(no-local-store)，一个都没开', async () => {
  const composition = fakeComposition({ indexedDb: false });
  const wasm = fakeWasm({ supported: false, reasons: ['no-worker', 'no-opfs'], diagnostics: [] });
  const warnings = [];
  await withBoot(async () => {
    const result = await boot.startLocal(
      browserDeps({ composition, wasm, warnings, hasIndexedDb: false }),
    );
    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'no-local-store');
    assert.equal(warnings.length, 1);
    assert.equal(composition.calls.layers.length, 0, '不开任何库');
    assert.equal(wasm.calls.create.length, 0);
    assert.equal(boot.localBootStats().storage, null);
  });
});

/* ============================== 6. desktop still Tauri SQLCipher (T648) */

test('桌面分支仍走 Tauri，wasm 一次都不询问', async () => {
  const composition = fakeComposition();
  const wasm = fakeWasm();
  const warnings = [];
  await withBoot(async () => {
    const result = await boot.startLocal({
      isDesktopRuntime: () => true,
      cipherProbe: async () => '4.20.0 community',
      serverId: 'srv-local',
      store: null,
      lifecycle: null,
      warn: (message, detail) => warnings.push({ message, detail }),
      loadModule: async () => composition.module,
      wasm,
    });

    assert.equal(result.status, 'running');
    assert.equal(composition.calls.sqlite, 1, '桌面用 db_* over IPC');
    assert.equal(composition.calls.indexedDb.length, 0);
    assert.equal(wasm.calls.detect, 0, '桌面不探测浏览器存储');
    assert.equal(wasm.calls.create.length, 0);
    assert.deepEqual(warnings, []);
    assert.equal(boot.localBootStats().storage, 'sqlite');
    assert.equal(boot.localBootStats().wasm, null, '桌面没有 wasm 诊断');
  });
});

/* ======================= 7. a real empty SQLite database reads as empty */

test('空 SQLite 库 → 读返回空/undefined，能力是 fts5（真实 node:sqlite）', async () => {
  const outDir = buildPackageWithSqlite();
  try {
    const pkg = await loadSqlitePackage(outDir);
    const scope = { server_id: 'srv-local', user_id: 'web', account_key: SCOPE_KEY };
    const storage = pkg.createNodeSqliteStorage({ path: ':memory:' });
    // The same class the wasm executor is handed (`defaultWasmStore`): the port
    // is the package's, never a copy — only the driver differs.
    assert.ok(storage instanceof pkg.SqliteStorage);

    const layer = pkg.createLocalWebLayer({ scope, anchorSeq: 0, storage: () => storage });
    try {
      const status = await layer.open();
      assert.equal(status.open, true);

      // A fresh database is empty, and *that* is the contract: `[]` for the list,
      // `undefined` for one session (= 需同步 → the store hydrates and back-fills).
      assert.deepEqual(await layer.readSessions(), []);
      assert.equal(await layer.readSession('ses_never_seen'), undefined);
      assert.equal(await layer.readSession(''), undefined);

      // Measured on the real engine, not assumed: the probe created `parts_fts`.
      assert.equal(storage.searchCapability, 'fts5');
    } finally {
      await layer.close();
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

/* Cleanup: the temp build tree is disposable. */
test.after(() => {
  rmSync(bootOut, { recursive: true, force: true });
});
