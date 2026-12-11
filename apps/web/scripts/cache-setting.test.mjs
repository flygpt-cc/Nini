#!/usr/bin/env node
/**
 * T677 — 本地缓存**容量帽**可配置：默认 1024 MiB（1 GiB），最小 256 MiB，不设上限。
 *
 *   node apps/web/scripts/cache-setting.test.mjs
 *
 * 与 `retention-setting.test.mjs` 同构，都跑真代码（不是只读源码断言）：
 *
 *   A. **解析层**（`lib/cacheSetting`）—— `256` / `'1024'` / `'1024 MiB'` /
 *      `'1024mb'` / `'1 GiB'` 通过；`255` 返回 `below-min`（不静默抬到 256）；
 *      空 / 非数字 / `<= 0` 回落 1024 并标 `invalid`；`999999` 通过（无上限）。
 *   B. **存储往返 + 策略换算** —— 写 `nini.localCacheMb`、读回、交给包的真实
 *      `resolveSyncPolicy` 后 `maxBytes` 等于输入换算值；存储不可用时模块级镜像
 *      仍在本页生效。
 *   C. **常量一致性** —— 本模块的 `CACHE_DEFAULT_MIB` / `CACHE_MIN_MIB` 换算成
 *      字节后必须等于包里的 `SYNC_DEFAULT_MAX_BYTES` / `SYNC_MIN_MAX_BYTES`。
 *   D. **接线** —— `useStore.ts` 的 purge policy 带 `maxBytes`；`setLocalCacheCap`
 *      先 parse 再 save 再 prune；设置页有两行（保留期 + 容量）；中英文案成对。
 *   E. **互不覆盖** —— 只改容量时保留期不变，反之亦然。
 *   F. **store 行为** —— 拒绝 `255` 不写存储、不 purge；保存后同一次 purge 的
 *      policy 同时带 `retentionMonths` 与 `maxBytes`（同一次解析，不重开库）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildPackage } from '../../../packages/nini-client-data/scripts/_build.mjs';
import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-cache-cap-'));
const storeBuild = path.join(storeOut, 'build');
const storeTsconfig = path.join(storeOut, 'tsconfig.test.json');
writeFileSync(
  storeTsconfig,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: storeBuild,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/steer.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
        path.join(webDir, 'src/lib/localSync.ts'),
        // T655 / T677 — the two settings under test (both imported by `useStore`).
        path.join(webDir, 'src/lib/retentionSetting.ts'),
        path.join(webDir, 'src/lib/cacheSetting.ts'),
        path.join(webDir, 'src/lib/i18n.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', storeTsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(storeBuild, 'node_modules'), 'dir');

const sdkOut = path.join(storeBuild, 'packages/nini-sdk-ts/src/index.js');
const rewriteSdkSpecifier = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewriteSdkSpecifier(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewriteSdkSpecifier(path.join(storeBuild, 'apps'));

const importBuilt = (relative) =>
  import(pathToFileURL(path.join(storeBuild, relative)).href);

const { useStore } = await importBuilt('apps/web/src/store/useStore.js');
const tap = await importBuilt('apps/web/src/lib/localTap.js');
const i18n = await importBuilt('apps/web/src/lib/i18n.js');
const cache = await importBuilt('apps/web/src/lib/cacheSetting.js');
const retention = await importBuilt('apps/web/src/lib/retentionSetting.js');

/* ============================================================ build: package */

const packageDir = buildPackage();
const pkg = await import(pathToFileURL(path.join(packageDir, 'index.js')).href);

test.after(() => {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
  rmSync(packageDir, { recursive: true, force: true });
  rmSync(storeOut, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

const KEY = 'nini.localCacheMb';
const RETENTION_KEY = 'nini.localRetention';
const MIB = 1024 * 1024;
const DEFAULT_SPELLINGS = [1024, '1024', '1024 MiB', '1024mb', 1024.9];

test.beforeEach(() => {
  cache.resetCacheForTests();
  retention.resetRetentionForTests();
  i18n.setLang('zh');
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
});

/** `localStorage`-like fake: a plain map, so "was it written" is observable. */
function fakeStorage() {
  const data = {};
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
  };
}

/** Records every eviction call, so the policy handed to the layer is visible. */
function fakeProvider() {
  const calls = [];
  const provider = {
    readSessions: async () => [],
    readSession: async () => undefined,
    writeSession: async () => ({}),
    evictBodies: async (options) => {
      calls.push(options);
      return { evicted: [] };
    },
  };
  return { provider, calls };
}

function resetStore() {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    status: 'connected',
    statusDetail: undefined,
    booted: true,
    visible: true,
    transport: null,
    sessions: {},
    sessionOrder: [],
    pinnedIds: [],
    activeSessionId: null,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    historyLoaded: {},
    history: {},
    sessionsHydrated: false,
    sessionHasMore: false,
    sessionCursor: null,
    localSync: null,
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    agents: null,
    agentFilter: null,
    selectedProject: null,
    gitProbe: null,
    gitStatus: null,
  });
}

/* ================================================== A. 解析层（配置校验） */

test('A1. 解析层：256 合法、255 被拒（下限 256，不钳制）', () => {
  assert.deepEqual(cache.parseCacheCap(256), { ok: true, mib: 256, fallback: null });
  assert.deepEqual(cache.parseCacheCap('256'), { ok: true, mib: 256, fallback: null });
  for (const value of [255, 255.9, '255', '255 MiB']) {
    const parsed = cache.parseCacheCap(value);
    assert.equal(parsed.ok, false, `${JSON.stringify(value)} 必须被拒绝`);
    assert.equal(parsed.reason, 'below-min');
    assert.equal(parsed.minimum, 256, '拒绝要带上下限，文案才能点名');
  }
  // 文案点名下限（真实 t() 调用）：中英文都带 256。
  const zh = i18n.t('settings.localCache.belowMin', { min: 256 });
  assert.match(zh, /256 MiB/);
  i18n.setLang('en');
  const en = i18n.t('settings.localCache.belowMin', { min: 256 });
  assert.match(en, /256 MiB/);
  i18n.setLang('zh');
});

test('A2. 解析层：三种写法 + GiB 换算；空/非数字/≤0 回落默认；无上限', () => {
  for (const value of DEFAULT_SPELLINGS) {
    assert.deepEqual(
      cache.parseCacheCap(value),
      { ok: true, mib: 1024, fallback: null },
      `${JSON.stringify(value)} 是合法设置`,
    );
  }
  assert.deepEqual(cache.parseCacheCap('1 GiB'), { ok: true, mib: 1024, fallback: null });
  assert.deepEqual(cache.parseCacheCap('2gb'), { ok: true, mib: 2048, fallback: null });
  // 无上限：再大的数也原样通过。
  assert.deepEqual(cache.parseCacheCap(999999), { ok: true, mib: 999999, fallback: null });
  assert.deepEqual(cache.parseCacheCap('999999'), {
    ok: true,
    mib: 999999,
    fallback: null,
  });

  // 没设置 / 空值 = 产品默认 1024（不是错误）。
  for (const value of [undefined, null, '']) {
    assert.deepEqual(cache.parseCacheCap(value), {
      ok: true,
      mib: 1024,
      fallback: 'empty',
    });
  }
  // 坏值回落 1024，并标 invalid（诊断里说明，而不是 NaN 静默关掉淘汰）。
  for (const value of [0, -1, 'abc', '3x', Number.NaN, {}]) {
    const parsed = cache.parseCacheCap(value);
    assert.equal(parsed.ok, true, `${JSON.stringify(value)} 不应抛错`);
    assert.equal(parsed.mib, 1024, `${JSON.stringify(value)} 回落 1024`);
    assert.equal(parsed.fallback, 'invalid');
  }
});

/* ================================== A/B. 持久化 + 换算 + 存储不可用镜像 */

test('B1. 存储：写 nini.localCacheMb、读回、做成 policy 后 maxBytes 等于换算值', () => {
  const storage = fakeStorage();
  assert.deepEqual(
    cache.readCacheCap(storage),
    { mib: 1024, fallback: null, configured: false },
    '没有存储项时就是默认 1024，且「未配置」（不覆盖层自己的策略）',
  );

  const saved = cache.saveCacheCap(512, storage);
  assert.equal(saved.ok, true);
  assert.equal(storage.data[KEY], '512', `写入现有 nini.* 存储键（${KEY}）`);
  cache.resetCacheForTests();
  const readBack = cache.readCacheCap(storage);
  assert.equal(readBack.mib, 512, '从同一键读回');
  assert.equal(readBack.configured, true);

  // 走一遍包的解析：设置层的数字 → policy 的字节数。
  const policy = pkg.resolveSyncPolicy({ maxBytes: cache.cacheCapBytes(readBack.mib) });
  assert.equal(policy.maxBytes, 512 * MIB, 'maxBytes 就是输入 MiB 的换算值');

  const rejected = cache.saveCacheCap(255, storage);
  assert.equal(rejected.ok, false);
  assert.equal(storage.data[KEY], '512', '被拒的 255 不许改写已有设置');

  // 存入坏值：读的时候回落 1024，并报告 invalid（不是抛错，也不是 NaN）。
  storage.data[KEY] = 'abc';
  cache.resetCacheForTests();
  assert.deepEqual(cache.readCacheCap(storage), {
    mib: 1024,
    fallback: 'invalid',
    configured: true,
  });

  // `'1 GiB'` 落盘成 1024。
  cache.saveCacheCap('1 GiB', storage);
  assert.equal(storage.data[KEY], '1024');
});

test('B2. 存储不可用：模块级镜像让当前页仍然生效', () => {
  const saved = cache.saveCacheCap(300, null);
  assert.equal(saved.ok, true);
  assert.deepEqual(cache.readCacheCap(null), { mib: 300, fallback: null, configured: true });
});

/* ================================================== C. 常量一致性（防漂） */

test('C1. CACHE_DEFAULT_MIB / CACHE_MIN_MIB 与包里常量逐字节一致', () => {
  assert.equal(cache.CACHE_DEFAULT_MIB * MIB, pkg.SYNC_DEFAULT_MAX_BYTES);
  assert.equal(cache.CACHE_MIN_MIB * MIB, pkg.SYNC_MIN_MAX_BYTES);
  assert.equal(cache.CACHE_DEFAULT_MIB, 1024);
  assert.equal(cache.CACHE_MIN_MIB, 256);
});

/* ==================================================== E. 两套设置互不覆盖 */

test('E1. 只改容量帽时保留期不变，反之亦然', () => {
  const storage = fakeStorage();
  retention.saveRetention(12, storage);
  cache.saveCacheCap(512, storage);
  retention.resetRetentionForTests();
  assert.equal(retention.readRetention(storage).retention, 12, '改容量不动保留期');
  assert.equal(storage.data[RETENTION_KEY], '12');
  assert.equal(storage.data[KEY], '512');

  cache.saveCacheCap('1 GiB', storage);
  retention.resetRetentionForTests();
  assert.equal(retention.readRetention(storage).retention, 12, '再改容量仍不影响保留期');
  assert.equal(storage.data[KEY], '1024');

  retention.saveRetention(3, storage);
  cache.resetCacheForTests();
  assert.equal(cache.readCacheCap(storage).mib, 1024, '改保留期不动容量帽');
});

/* ============================================================ F. store 行为 */

test('F1. setLocalCacheCap(255) 被拒：不写存储、不 purge', async () => {
  resetStore();
  const { provider, calls } = fakeProvider();
  tap.setLocalReadProvider(provider);

  const result = await useStore.getState().setLocalCacheCap(255);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'below-min');
  assert.equal(result.minimum, 256);
  assert.equal(calls.length, 0, '被拒的调用不触发清理');
  assert.deepEqual(
    cache.readCacheCap(),
    { mib: 1024, fallback: null, configured: false },
    '被拒后仍无设置（没有把 255 写成 256）',
  );
});

test('F2. 保存后立即 purge：同一 policy 同时带 retentionMonths 与 maxBytes', async () => {
  resetStore();
  const { provider, calls } = fakeProvider();
  tap.setLocalReadProvider(provider);

  // 未设置：交回 undefined，层自己的（开库注入的）策略说了算。
  await useStore.getState().pruneLocalBodies();
  assert.equal(calls.length, 1);
  assert.equal(calls[0], undefined);

  // 只设置容量帽：一次解析里只有 maxBytes。
  const saved = await useStore.getState().setLocalCacheCap(512);
  assert.equal(saved.ok, true);
  assert.deepEqual(calls.at(-1), { policy: { maxBytes: 512 * MIB } });

  // 再设置保留期：下一次 purge 的同一个 policy 对象里两样都在。
  const retentionSaved = await useStore.getState().setLocalRetention(3);
  assert.equal(retentionSaved.ok, true);
  assert.deepEqual(calls.at(-1), {
    policy: { retentionMonths: 3, maxBytes: 512 * MIB },
  });
});

/* ================================================= D. 源码接线 + UI + 文案 */

const readSource = (relative) => readFileSync(path.resolve(webDir, relative), 'utf8');

test('D1. useStore：purge 复用同一个组装函数（带 maxBytes），不再手写第二套', () => {
  const store = readSource('src/store/useStore.ts');

  const pruneAt = store.indexOf('pruneLocalBodies: async');
  const pruneSlice = store.slice(pruneAt, store.indexOf('setLocalRetention: async', pruneAt));
  assert.ok(pruneAt >= 0, 'pruneLocalBodies 存在');
  assert.match(pruneSlice, /syncPolicyInput\(\)/, 'purge 与开库注入用同一个函数');
  assert.match(pruneSlice, /maxBytes/, 'policy 里确实带 maxBytes');
  assert.doesNotMatch(
    pruneSlice,
    /readCacheCap\(|cacheCapBytes\(/,
    'purge 里不再手写第二套容量组装（防漂移）',
  );

  // 组装函数本体：两项各读一次，maxBytes 由 MiB 换算而来。
  const lib = readSource('src/lib/retentionSetting.ts');
  const fnAt = lib.indexOf('export function syncPolicyInput');
  const fnSlice = lib.slice(fnAt, lib.indexOf('export const retentionPolicyInput', fnAt));
  assert.ok(fnAt >= 0, 'syncPolicyInput 存在');
  assert.match(fnSlice, /readRetentionValue\(/, '读保留期');
  assert.match(fnSlice, /readCacheValue\(/, '读容量帽');
  assert.match(fnSlice, /maxBytes/, '组装结果带 maxBytes');
  assert.match(fnSlice, /cacheCapBytes\(/, 'MiB 换算成字节');
  assert.match(fnSlice, /configured/, '未设置的字段不出现，让包默认值说了算');

  const capAt = store.indexOf('setLocalCacheCap: async');
  const capSlice = store.slice(capAt, store.indexOf('refreshSessions: async', capAt));
  assert.ok(capAt >= 0, 'setLocalCacheCap 存在');
  const rejectAt = capSlice.indexOf('parseCacheCap(');
  const saveAt = capSlice.indexOf('saveCacheCap(');
  const pruneCallAt = capSlice.indexOf('pruneLocalBodies()');
  assert.ok(rejectAt >= 0, '保存前先解析');
  assert.ok(saveAt >= 0, '通过后才写存储');
  assert.ok(pruneCallAt >= 0, '写完立即跑一次 purge');
  assert.ok(rejectAt < saveAt, '拒绝发生在写存储之前');
  assert.ok(saveAt < pruneCallAt, '写存储发生在 purge 之前');
});

test('D4. App.tsx：开库注入用的是同时含 maxBytes 的 syncPolicyInput', () => {
  const app = readSource('src/App.tsx');
  assert.match(
    app,
    /import \{ syncPolicyInput as retentionPolicyInput \} from '\.\/lib\/retentionSetting'/,
    'boot 导入的是组合函数（本地别名保持历史调用名）',
  );
  assert.match(app, /syncPolicy: retentionPolicyInput\(\)/, 'syncPolicy: 注入的就是它');
  assert.equal(
    retention.retentionPolicyInput,
    retention.syncPolicyInput,
    '历史别名与组合函数是同一个对象（不会各说各话）',
  );
});

test('D5. 开库注入的实际值：设了 2 GiB 就是 2 GiB（fake storage，不走浏览器）', () => {
  const storage = fakeStorage();
  cache.saveCacheCap(2048, storage);
  retention.saveRetention(3, storage);
  // 清掉模块级镜像，逼组装函数真的从 fake storage 读。
  cache.resetCacheForTests();
  retention.resetRetentionForTests();

  assert.deepEqual(retention.syncPolicyInput({}, storage), {
    retentionMonths: 3,
    maxBytes: 2048 * MIB,
  });

  // 两项都没设置：一个字段都不传，让包默认值说了算。
  cache.resetCacheForTests();
  retention.resetRetentionForTests();
  assert.deepEqual(retention.syncPolicyInput({}, fakeStorage()), {});
});

test('D6. 一次解析：每次组装 readRetention / readCacheCap 各只调用一次', () => {
  let retentionCalls = 0;
  let cacheCalls = 0;
  const input = retention.syncPolicyInput({
    readRetention: () => {
      retentionCalls += 1;
      return { retention: 3, fallback: null, configured: true };
    },
    readCacheCap: () => {
      cacheCalls += 1;
      return { mib: 2048, fallback: null, configured: true };
    },
  });
  assert.deepEqual(input, { retentionMonths: 3, maxBytes: 2048 * MIB });
  assert.equal(retentionCalls, 1, 'readRetention 只被调用一次');
  assert.equal(cacheCalls, 1, 'readCacheCap 只被调用一次');
});

test('D2. 设置页：保留期行下面有容量行（输入 / 保存 / 恢复默认）', () => {
  const page = readSource('src/components/SettingsPage.tsx');
  assert.match(page, /data-testid="settings-retention-row"/, '保留期行仍在');
  assert.match(page, /data-testid="settings-cache-cap"/, '设置里有容量这一项');
  assert.match(page, /data-testid="settings-cache-cap-input"/, '容量输入');
  assert.match(page, /min=\{CACHE_MIN_MIB\}/, '输入框下限 = 256');
  assert.match(page, /data-testid="settings-cache-cap-save"/, '保存按钮');
  assert.match(page, /data-testid="settings-cache-cap-default"/, '恢复默认按钮');
  assert.match(page, /setLocalCacheCap\(/, '保存入口就是会拒绝的 store action');
  assert.match(page, /settings\.localCache\.belowMin/, '拒绝时点名下限');
  assert.match(page, /CACHE_DEFAULT_MIB/, '恢复默认用真实常量');
});

test('D3. i18n：settings.localCache.* 中英成对，占位符一致', () => {
  const copy = readSource('src/lib/i18n.ts');
  for (const key of [
    'title',
    'hint',
    'unit',
    'save',
    'restoreDefault',
    'belowMin',
    'invalidFallback',
    'saved',
  ]) {
    assert.match(
      copy,
      new RegExp(`'settings\\.localCache\\.${key}': \\{\\s*zh: '[^']+',\\s*en: '[^']+',`),
      `settings.localCache.${key} 必须中英成对`,
    );
  }
  // 占位符：{min} 与 {mib} 两种语言都在，且运行时插值成立。
  assert.equal(i18n.t('settings.localCache.belowMin', { min: 256 }), '本地容量不能小于 256 MiB');
  assert.equal(i18n.t('settings.localCache.invalidFallback', { mib: 1024 }), '存储的容量设置无效，已按 1024 MiB 处理');
  i18n.setLang('en');
  assert.equal(
    i18n.t('settings.localCache.belowMin', { min: 256 }),
    'Local cache size cannot be smaller than 256 MiB',
  );
  assert.equal(
    i18n.t('settings.localCache.invalidFallback', { mib: 1024 }),
    'The stored cache size was invalid; using 1024 MiB',
  );
  i18n.setLang('zh');
});
