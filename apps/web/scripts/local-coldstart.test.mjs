#!/usr/bin/env node
/**
 * P1 cold start — persisted connection identity + early local boot.
 *
 *   node apps/web/scripts/local-coldstart.test.mjs
 *
 * Against the real compiled `localColdStart` + `localBoot` + `localServerId`
 * and a fake composition (no database, no wasm, no network):
 *
 *   1. a cached `server_id` for the connection scope opens the local layer
 *      **before** `/api/info` (`earlyLocalBoot`, `anchorSeq: 0`); the real
 *      `/api/info` id arriving later is persisted and does not reopen;
 *   2. a different `/api/info` id (switched host) **stops** the cached layer and
 *      reopens it with the real id — the cached account can never be written;
 *   3. no cached id → `earlyLocalBoot` is a no-op (old behaviour: start after
 *      info);
 *   4. kill switch `off` / `shadow` → nothing imported, nothing opened;
 *   5. `LocalBootControl.syncIdentity` reconciles from `bootstrap()` and
 *      `alignCursor` moves a behind layer's cursor to the snapshot `last_seq`;
 *   6. storage per scope: no cross-host leakage, forgetting one scope keeps the
 *      other, malformed/throwing storage is silent, and the record never holds a
 *      token.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------------ build */

const out = mkdtempSync(path.join(os.tmpdir(), 'nini-local-coldstart-'));
execFileSync(
  tscBin,
  [
    path.join(webDir, 'src/lib/localTap.ts'),
    path.join(webDir, 'src/lib/localBoot.ts'),
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    path.join(webDir, 'src/lib/tauriSqlExecutor.ts'),
    path.join(webDir, 'src/lib/localServerId.ts'),
    path.join(webDir, 'src/lib/localColdStart.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    out,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const boot = await import(pathToFileURL(path.join(out, 'localBoot.js')).href);
const cold = await import(pathToFileURL(path.join(out, 'localColdStart.js')).href);
const tap = await import(pathToFileURL(path.join(out, 'localTap.js')).href);
const ids = await import(pathToFileURL(path.join(out, 'localServerId.js')).href);

test.after(async () => {
  await boot.stopLocal();
  rmSync(out, { recursive: true, force: true });
});

/* ----------------------------------------------------------------- fakes */

const NOW = '2026-12-10T00:00:00.000Z';

function makeStore({ flag } = {}) {
  const map = new Map();
  if (flag !== undefined) map.set(tap.LOCAL_FLAG_KEY, flag);
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}

/** Fake composition: one fresh layer per create, with its scope/options recorded. */
function fakeComposition() {
  const calls = { imports: 0, layers: [], scopes: [], anchors: [], closed: 0, options: [] };
  const module = {
    createLocalWebLayer: (options) => {
      calls.options.push(options);
      calls.scopes.push(options.scope?.server_id ?? null);
      calls.anchors.push(options.anchorSeq ?? 0);
      let opened = false;
      let persisted = options.anchorSeq ?? 0;
      const layer = {
        databaseName: `nini-client-${options.scope?.account_key ?? 'x'}`,
        opened,
        get status() {
          return {
            mode: 'local',
            open: opened,
            database_name: layer.databaseName,
            applied_seq: persisted,
            persisted_seq: persisted,
          };
        },
        open: async () => {
          opened = true;
          return layer.status;
        },
        close: async () => {
          opened = false;
          calls.closed += 1;
        },
        feed: async () => 'applied',
        readSessions: async () => [],
        readSession: async () => undefined,
        writeSession: async () => 0,
      };
      calls.layers.push(layer);
      return layer;
    },
    createStorage: (databaseName) => ({ databaseName }),
    sha256Hex: (text) => `key:${text}`,
  };
  return { calls, module };
}

function bootInput({ composition, store }) {
  const warnings = [];
  return {
    store,
    boot: {
      loadModule: async () => {
        composition.calls.imports += 1;
        return composition.module;
      },
      hasIndexedDb: () => true,
      wasm: null,
      lifecycle: null,
      warn: (message) => warnings.push(message),
      now: () => NOW,
    },
    warnings,
  };
}

async function reset() {
  await boot.stopLocal();
  cold.resetLocalColdStartForTest();
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
}

/* ------------------------------------------------------------- A. identity */

test('A1. per-scope server id: no cross-host leak, forget only one, no token, silent failures', () => {
  const store = makeStore();
  ids.rememberServerId('direct:http://a', 'srv_a', store);
  ids.rememberServerId('relay:https://r', 'srv_r', store);
  assert.equal(ids.readCachedServerId('direct:http://a', store), 'srv_a');
  assert.equal(ids.readCachedServerId('relay:https://r', store), 'srv_r');
  assert.equal(ids.readCachedServerId('direct:http://b', store), null, '另一台 host 不得串');

  ids.forgetServerId('direct:http://a', store);
  assert.equal(ids.readCachedServerId('direct:http://a', store), null);
  assert.equal(ids.readCachedServerId('relay:https://r', store), 'srv_r', '只清理当前连接');

  const raw = store.getItem(ids.SERVER_ID_STORAGE_KEY);
  assert.ok(raw && raw.includes('srv_r'));
  assert.ok(!/token|code|clientToken/i.test(raw), '记录里只有 scope + server_id');

  // Malformed / throwing storage is silent (null → old behaviour).
  const broken = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('blocked');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
  assert.equal(ids.readCachedServerId('direct:http://a', broken), null);
  assert.doesNotThrow(() => ids.rememberServerId('direct:http://a', 'srv_x', broken));
  assert.doesNotThrow(() => ids.forgetServerId('direct:http://a', broken));
  const malformed = makeStore();
  malformed.map.set(ids.SERVER_ID_STORAGE_KEY, '{not json');
  assert.equal(ids.readCachedServerId('direct:http://a', malformed), null);
});

/* ------------------------------------------------------------ B. cold boot */

test('B1. cached id opens early (anchorSeq 0); confirming the same id does not reopen', async () => {
  await reset();
  const store = makeStore();
  const composition = fakeComposition();
  const { boot: bootDeps } = bootInput({ composition, store });
  const scope = 'direct:http://local';
  ids.rememberServerId(scope, 'srv_cached', store);

  const early = await cold.earlyLocalBoot({ scope, store, boot: bootDeps });
  assert.equal(early?.status, 'running', '缓存命中 → 提前打开本地库');
  assert.equal(composition.calls.layers.length, 1, '缓存命中 → 提前打开本地库');
  assert.deepEqual(composition.calls.scopes, ['srv_cached'], '用缓存的 server_id 选 account');
  assert.deepEqual(composition.calls.anchors, [0], '早期启动 anchorSeq = 0');

  const confirmed = await cold.confirmLocalBoot({
    scope,
    serverId: 'srv_cached',
    anchorSeq: 42,
    store,
    boot: bootDeps,
  });
  assert.equal(confirmed?.status, 'running');
  assert.equal(composition.calls.layers.length, 1, '同一 server_id 幂等，不重开');
  assert.equal(composition.calls.closed, 0);
  assert.equal(ids.readCachedServerId(scope, store), 'srv_cached');
});

test('B2. /api/info returns a different server_id → stop cached layer, reopen with real id', async () => {
  await reset();
  const store = makeStore();
  const composition = fakeComposition();
  const { boot: bootDeps } = bootInput({ composition, store });
  const scope = 'direct:http://local';
  ids.rememberServerId(scope, 'srv_old_host', store);

  await cold.earlyLocalBoot({ scope, store, boot: bootDeps });
  assert.deepEqual(composition.calls.scopes, ['srv_old_host']);

  const confirmed = await cold.confirmLocalBoot({
    scope,
    serverId: 'srv_real',
    anchorSeq: 9,
    store,
    boot: bootDeps,
  });
  assert.equal(confirmed?.status, 'running');
  assert.deepEqual(composition.calls.scopes, ['srv_old_host', 'srv_real'], '用真实 id 重开');
  assert.deepEqual(composition.calls.anchors, [0, 9]);
  assert.equal(composition.calls.closed, 1, '旧的（错误 host）层必须先 stop');
  assert.equal(ids.readCachedServerId(scope, store), 'srv_real', '缓存更新为真实 id');
  assert.equal(boot.localBootIdentity()?.serverId, 'srv_real');
});

test('B3. no cached server_id → early is a no-op; confirm starts after info', async () => {
  await reset();
  const store = makeStore();
  const composition = fakeComposition();
  const { boot: bootDeps } = bootInput({ composition, store });
  const scope = 'direct:http://fresh';

  const early = await cold.earlyLocalBoot({ scope, store, boot: bootDeps });
  assert.equal(early, null, '无缓存不提前启动');
  assert.equal(composition.calls.imports, 0, '不 import 包');
  assert.equal(composition.calls.layers.length, 0);

  const confirmed = await cold.confirmLocalBoot({
    scope,
    serverId: 'srv_fresh',
    anchorSeq: 7,
    store,
    boot: bootDeps,
  });
  assert.equal(confirmed?.status, 'running', 'info 之后照常启动');
  assert.deepEqual(composition.calls.scopes, ['srv_fresh']);
  assert.deepEqual(composition.calls.anchors, [7]);
  assert.equal(ids.readCachedServerId(scope, store), 'srv_fresh');
});

test('B4. kill switch off / shadow → neither early nor confirm starts anything', async () => {
  for (const flag of ['off', 'shadow']) {
    await reset();
    const store = makeStore({ flag });
    const composition = fakeComposition();
    const { boot: bootDeps } = bootInput({ composition, store });
    const scope = 'direct:http://local';
    ids.rememberServerId(scope, 'srv_cached', store);

    assert.equal(await cold.earlyLocalBoot({ scope, store, boot: bootDeps }), null);
    assert.equal(
      await cold.confirmLocalBoot({ scope, serverId: 'srv_cached', store, boot: bootDeps }),
      null,
    );
    assert.equal(composition.calls.imports, 0, `${flag}: 不 import 包`);
    assert.equal(composition.calls.layers.length, 0, `${flag}: 不开库`);
  }
});

test('B5. control.syncIdentity reconciles a mid-flight early boot; matching id is free', async () => {
  await reset();
  const store = makeStore();
  const composition = fakeComposition();
  const { boot: bootDeps } = bootInput({ composition, store });
  const scope = 'direct:http://local';
  ids.rememberServerId(scope, 'srv_cached', store);

  const early = cold.earlyLocalBoot({ scope, store, boot: bootDeps });
  // `/api/info` answers while the cached open is still in flight.
  const sync = tap.localBootControl().syncIdentity('srv_other');
  const [earlyResult, report] = await Promise.all([early, sync]);
  assert.equal(earlyResult?.status, 'running');
  // P2: the switch report reaches `bootstrap()` so the console can tell the
  // user once which cached server's layer was closed.
  assert.deepEqual(report, { switched: true, previousServerId: 'srv_cached' });
  assert.deepEqual(composition.calls.scopes, ['srv_cached', 'srv_other'], '等早期完成后换真实 id');
  assert.equal(composition.calls.closed, 1);
  assert.equal(boot.localBootIdentity()?.serverId, 'srv_other');
  // 旧缓存不删除：旧层只是 close（两次 create 的层都在记录里，库名不同）。
  assert.equal(composition.calls.layers.length, 2, '旧库只关闭不删除');
  assert.notEqual(
    composition.calls.layers[0].databaseName,
    composition.calls.layers[1].databaseName,
  );

  const before = composition.calls.layers.length;
  assert.equal(
    await tap.localBootControl().syncIdentity('srv_other'),
    undefined,
    'id 相同不报切换',
  );
  assert.equal(composition.calls.layers.length, before, 'id 相同不重开');
});

test('B6. control.alignCursor advances a behind layer and leaves an ahead one alone', async () => {
  await reset();
  const store = makeStore();
  const composition = fakeComposition();
  const { boot: bootDeps } = bootInput({ composition, store });
  const scope = 'direct:http://local';
  ids.rememberServerId(scope, 'srv_cached', store);

  await cold.earlyLocalBoot({ scope, store, boot: bootDeps });
  // Cached layer opened with anchorSeq 0 (persisted_seq 0); snapshot says 50.
  await tap.localBootControl().alignCursor(50);
  assert.deepEqual(composition.calls.anchors, [0, 50], '落后 → 以 attach seq 重开');
  assert.equal(composition.calls.closed, 1);
  assert.equal(boot.localLayer()?.status.persisted_seq, 50);

  await tap.localBootControl().alignCursor(20);
  assert.equal(composition.calls.layers.length, 2, '游标已在前方 → 不动');
});

test('B7. App wires earlyLocalBoot before connectLive and confirmLocalBoot on connected', () => {
  const app = readFileSync(path.join(webDir, 'src/App.tsx'), 'utf8');
  const earlyAt = app.indexOf('void earlyLocalBoot(');
  const connectAt = app.indexOf('void connectLive(config)');
  assert.ok(earlyAt > 0, 'App must call earlyLocalBoot');
  assert.ok(connectAt > 0, 'App must call connectLive');
  assert.ok(earlyAt < connectAt, 'early local boot must be issued before /api/info (connectLive)');
  assert.match(app, /void confirmLocalBoot\(/, 'App confirms/reconciles after connected');
  assert.ok(!/startLocal\(/.test(app), 'App no longer calls startLocal directly');
});
