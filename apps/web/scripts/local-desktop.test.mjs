#!/usr/bin/env node
/**
 * Desktop local boot — **only the StoragePort changes** (T648).
 *
 *   node apps/web/scripts/local-desktop.test.mjs
 *
 * `apps/web/dist` runs inside the Tauri webview, so `localBoot` detects the
 * desktop shell and hands the *same* `createLocalWebLayer` a different
 * `StoragePort`:
 *
 *   browser  `IndexedDbStorage` (`nini-client-<accountKey>`)
 *   desktop  `SqliteStorage` + the Tauri IPC executor (`db_*`, SQLCipher)
 *
 * What this file pins, against the real compiled `localBoot` + a fake
 * composition (no database, no Tauri, no keychain):
 *
 *   1. desktop → `createSqliteStorage()` is used and `createStorage()` is not;
 *   2. browser → the exact opposite (IndexedDB stays the default);
 *   3. both paths produce the **same layer options** (`scope`, `anchorSeq`) — the
 *      T647 read path / T650 write path cannot branch by platform;
 *   4. before opening, `db_cipher` is checked: a blank version or a rejected
 *      probe degrades to the network path with one warn and opens nothing.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------- build: boot */

const bootOut = mkdtempSync(path.join(os.tmpdir(), 'nini-local-desktop-'));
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

/* ------------------------------------------------------------ fake layer */

function fakeStatus(name) {
  return { mode: 'local', open: true, database_name: name, applied_seq: 0, persisted_seq: 0 };
}

function fakeStorage(kind) {
  const name = kind === 'sqlite' ? 'client-data.sqlite3' : 'nini-client-abc';
  return {
    kind,
    opened: false,
    operations: [],
    async open() {
      this.opened = true;
      this.operations.push('open');
    },
    async close() {
      this.opened = false;
      this.operations.push('close');
    },
    async closeAll() {},
    for() {
      return {
        host: 'host-0',
        getCursor: async () => null,
        setCursor: async () => undefined,
        put: async () => undefined,
        remove: async () => undefined,
        loadSession: async () => undefined,
        loadSessionList: async () => [],
        commitEvents: async () => 0,
        scan: async () => ({ items: [] }),
      };
    },
    quota: () => ({ quotaBytes: 0, usageBytes: 0 }),
    deleteHost: async () => undefined,
    wipeScope: async () => undefined,
  };
}

function fakeComposition({ withSqlite = true } = {}) {
  const calls = { indexedDb: [], sqlite: 0, layers: [] };
  const layer = {
    databaseName: 'nini-client-abc',
    opened: true,
    status: fakeStatus('nini-client-abc'),
    async open() {
      return this.status;
    },
    async close() {},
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
  return {
    calls,
    module: {
      createLocalWebLayer(options) {
        calls.layers.push(options);
        return layer;
      },
      createStorage(databaseName) {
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
      sha256Hex: () => '0123456789abcdef',
    },
  };
}

/** Every `startLocal` in this file must be torn down before the next one. */
async function withBoot(deps, run) {
  try {
    await run();
  } finally {
    await boot.stopLocal();
  }
}

const DESKTOP = { isDesktopRuntime: () => true, cipherProbe: async () => '4.20.0 community' };

test('desktop → SqliteStorage is used and IndexedDB is not', async () => {
  const fake = fakeComposition();
  const warnings = [];
  await withBoot({}, async () => {
    const result = await boot.startLocal({
      ...DESKTOP,
      serverId: 'srv-1',
      anchorSeq: 42,
      warn: (message, detail) => warnings.push({ message, detail }),
      loadModule: async () => fake.module,
    });
    assert.equal(result.status, 'running');
    assert.equal(fake.calls.sqlite, 1, 'the desktop store must be created');
    assert.equal(fake.calls.indexedDb.length, 0, 'IndexedDB must not be touched');
    assert.equal(boot.localBootStats().storage, 'sqlite');
    assert.deepEqual(warnings, [], 'a healthy boot must not warn');
  });
});

test('a browser without wasm keeps IndexedDB — the desktop store is never created', async () => {
  const fake = fakeComposition();
  await withBoot({}, async () => {
    const result = await boot.startLocal({
      isDesktopRuntime: () => false,
      hasIndexedDb: () => true,
      // T653: the browser *prefers* the wasm store; that path is
      // `local-storage-switch.test.mjs`. Here it is disabled so this file keeps
      // pinning the T648 rule: the desktop store is never built on the web.
      wasm: null,
      serverId: 'srv-1',
      loadModule: async () => fake.module,
    });
    assert.equal(result.status, 'running');
    assert.equal(fake.calls.sqlite, 0);
    assert.equal(boot.localBootStats().storage, 'indexeddb');
    // The factory the layer was handed is the IndexedDB one (the real layer calls
    // it with its own name in `open()`; the fake records nothing).
    const port = fake.calls.layers[0].storage('nini-client-abc');
    assert.equal(port.kind, 'indexeddb');
    assert.equal(fake.calls.indexedDb.length, 1);
    assert.equal(fake.calls.indexedDb[0].databaseName, 'nini-client-abc');
  });
});

test('both platforms pass the same layer options — only the port differs', async () => {
  const desktop = fakeComposition();
  let desktopOptions;
  await withBoot({}, async () => {
    await boot.startLocal({
      ...DESKTOP,
      serverId: 'srv-1',
      anchorSeq: 7,
      loadModule: async () => desktop.module,
    });
    desktopOptions = desktop.calls.layers[0];
    assert.equal(desktopOptions.storage(desktopOptions.scope.account_key).kind, 'sqlite');
  });
  await boot.stopLocal();

  const web = fakeComposition();
  let webOptions;
  await withBoot({}, async () => {
    await boot.startLocal({
      isDesktopRuntime: () => false,
      hasIndexedDb: () => true,
      wasm: null,
      serverId: 'srv-1',
      anchorSeq: 7,
      loadModule: async () => web.module,
    });
    webOptions = web.calls.layers[0];
    assert.equal(webOptions.storage(webOptions.scope.account_key).kind, 'indexeddb');
  });

  assert.deepEqual(desktopOptions.scope, webOptions.scope);
  assert.equal(desktopOptions.anchorSeq, webOptions.anchorSeq);
});

test('a blank cipher_version degrades without opening anything', async () => {
  const fake = fakeComposition();
  const warnings = [];
  await withBoot({}, async () => {
    const result = await boot.startLocal({
      isDesktopRuntime: () => true,
      cipherProbe: async () => '',
      serverId: 'srv-1',
      warn: (message) => warnings.push(message),
      loadModule: async () => fake.module,
    });
    assert.equal(result.status, 'degraded');
    assert.equal(result.reason, 'sqlcipher-unavailable');
    assert.equal(fake.calls.layers.length, 0);
    assert.equal(fake.calls.sqlite, 0);
    assert.equal(warnings.length, 1, 'exactly one warn, never a crash');
    assert.equal(boot.localBootStats().storage, null);
  });
});

test('a rejected db_cipher (legacy plaintext / wrong key) also degrades', async () => {
  const fake = fakeComposition();
  const warnings = [];
  await withBoot({}, async () => {
    const result = await boot.startLocal({
      isDesktopRuntime: () => true,
      cipherProbe: async () => {
        throw new Error(
          'tauri db_cipher failed: client-data database cannot be decrypted with the configured key',
        );
      },
      serverId: 'srv-1',
      warn: (message, detail) => warnings.push({ message, detail }),
      loadModule: async () => fake.module,
    });
    assert.equal(result.status, 'degraded');
    assert.match(result.reason, /^client-data-db: /);
    assert.match(result.reason, /cannot be decrypted/);
    assert.equal(fake.calls.layers.length, 0);
    assert.equal(warnings.length, 1);
  });
});

/* Cleanup: the temp build tree is disposable. */
test.after(() => {
  rmSync(bootOut, { recursive: true, force: true });
});
