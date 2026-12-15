#!/usr/bin/env node
/**
 * T655 — 本地缓存**内容保留期**可配置：`permanent | 3..N 个月`，默认 6，最小 3。
 *
 *   node apps/web/scripts/retention-setting.test.mjs
 *
 * 三层校验都跑真代码（不是读源码断言）：
 *
 *   A. **解析层**（`lib/retentionSetting`）—— `<3` 返回 `below-min`（不静默抬到 3），
 *      非数字 / `<=0` 回落 6 并标 `invalid`，`permanent` / 3 / 6 / 12 原样通过。
 *   B. **store + 包层**（真实 `useStore` action + 真实 `createLocalWebLayer` 挂在
 *      `MemoryStorage` 上）—— 默认 6 个月、`permanent` 下 120 个月前的正文仍在、
 *      `permanent` 仍受体积上限约束、墓碑在两种设置下都不被内容 purge 删除。
 *   C. **不重启生效** —— 同一个已打开的库（`layer.syncPolicy` 仍是开库时的 6），
 *      改设置后**同一次运行内**的第二次 purge 用新值；不刷新页面、不重开库。
 *
 * 前端本地层之外的 IndexedDB / SQLite 行为由包自己的测试覆盖；这里不需要浏览器。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildPackage } from '../../../packages/nini-client-data/scripts/_build.mjs';
import { installWatchdog } from '../../../packages/nini-client-data/scripts/_watchdog.mjs';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

installWatchdog();

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const storeOut = mkdtempSync(path.join(os.tmpdir(), 'nini-retention-'));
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
        paths: WORKSPACE_PATHS,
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
        // T655 — the setting under test (also imported by `useStore`).
        path.join(webDir, 'src/lib/retentionSetting.ts'),
        path.join(webDir, 'src/lib/i18n.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', storeTsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(storeBuild, 'node_modules'), 'dir');

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(storeBuild, 'apps'), storeBuild);

const importBuilt = (relative) => import(pathToFileURL(path.join(storeBuild, relative)).href);

const { useStore } = await importBuilt('apps/web/src/store/useStore.js');
const tap = await importBuilt('apps/web/src/lib/localTap.js');
const i18n = await importBuilt('apps/web/src/lib/i18n.js');
const retention = await importBuilt('apps/web/src/lib/retentionSetting.js');

/* ============================================================ build: package */

const packageDir = buildPackage();
const pkg = await import(pathToFileURL(path.join(packageDir, 'index.js')).href);
const { MemoryStorage, createLocalWebLayer } = pkg;

test.after(() => {
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
  rmSync(packageDir, { recursive: true, force: true });
  rmSync(storeOut, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

const NOW = '2026-12-11T00:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const A = 'ses_a';
const B = 'ses_b';
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const KEY = 'nini.localRetention';

test.beforeEach(() => {
  retention.resetRetentionForTests();
  i18n.setLang('zh');
  tap.setLocalReadProvider(null);
  tap.detachLocalTap();
});

function sessionRow(id) {
  return {
    id,
    title: `会话 ${id}`,
    cwd: null,
    model: null,
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
    queue_len: 0,
  };
}

function bundle(id, { text = '正文', extraMessages = [] } = {}) {
  return {
    session: sessionRow(id),
    messages: [
      { id: `msg_${id}_1`, session_id: id, session: id, role: 'user', created_at: NOW },
      ...extraMessages,
    ],
    parts: [{ id: `prt_${id}_1`, message_id: `msg_${id}_1`, session_id: id, type: 'text', text }],
  };
}

/** A real local layer over in-memory storage, exposed through the store seam. */
async function localLayer(policy = {}) {
  const storage = new MemoryStorage();
  let clock = NOW_MS;
  const layer = createLocalWebLayer({
    scope: { server_id: 'srv', user_id: 'web', account_key: 'abc123' },
    storage: () => storage,
    nowIso: () => new Date(clock).toISOString(),
    now: () => clock,
    policy,
  });
  await layer.open();
  const provider = {
    readSessions: () => layer.readSessions(),
    readSession: (id) => layer.readSession(id),
    writeSession: (row) => layer.writeSession(row),
    syncStats: () => layer.syncStats(),
    evictBodies: (options) => layer.evictBodies(options),
    get syncPolicy() {
      return layer.syncPolicy;
    },
  };
  return {
    layer,
    provider,
    storage,
    write: (row) => layer.writeSession(row),
    advance(ms) {
      clock += ms;
    },
    close: () => layer.close(),
  };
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

/* ================================================== A. 解析层（配置校验） */

test('A1. 解析层：<3 个月被拒（下限 3），不静默抬到 3', () => {
  for (const value of [1, 2, 2.9, '1', '2', ' 2 ']) {
    const parsed = retention.parseRetention(value);
    assert.equal(parsed.ok, false, `${JSON.stringify(value)} 必须被拒绝`);
    assert.equal(parsed.reason, 'below-min');
    assert.equal(parsed.minimum, 3, '拒绝要带上下限，文案才能点名');
  }
  // 文案点名下限（真实 t() 调用，不是读源码）：中文 / 英文都带 3。
  const zh = i18n.t('settings.localRetention.belowMin', { min: 3 });
  assert.match(zh, /3 个月/);
  i18n.setLang('en');
  const en = i18n.t('settings.localRetention.belowMin', { min: 3 });
  assert.match(en, /3 months/);
  i18n.setLang('zh');
});

test('A2. 解析层：最小值 3、默认 6、支持 12 与 permanent；非数字/≤0 回落 6', () => {
  assert.deepEqual(retention.parseRetention(3), { ok: true, retention: 3, fallback: null });
  assert.deepEqual(retention.parseRetention('6'), { ok: true, retention: 6, fallback: null });
  assert.deepEqual(retention.parseRetention(12), { ok: true, retention: 12, fallback: null });
  assert.deepEqual(retention.parseRetention('permanent'), {
    ok: true,
    retention: 'permanent',
    fallback: null,
  });
  // 没设置 / 空值 = 产品默认 6（不是错误）。
  assert.deepEqual(retention.parseRetention(undefined), {
    ok: true,
    retention: 6,
    fallback: 'empty',
  });
  assert.deepEqual(retention.parseRetention(''), { ok: true, retention: 6, fallback: 'empty' });
  // 坏值回落 6，并标 invalid（诊断里说明，而不是 NaN 静默关掉淘汰）。
  for (const value of [0, -3, 'abc', '3x', Number.NaN, {}]) {
    const parsed = retention.parseRetention(value);
    assert.equal(parsed.ok, true, `${JSON.stringify(value)} 不应抛错`);
    assert.equal(parsed.retention, 6, `${JSON.stringify(value)} 回落 6`);
    assert.equal(parsed.fallback, 'invalid');
  }
});

/* ================================================ A. 持久化 + 读取路径 */

test('A3. 存储：沿用 nini.* 键；被拒的 <3 不落盘；读回落值不覆盖好值', () => {
  const storage = fakeStorage();
  assert.deepEqual(
    retention.readRetention(storage),
    { retention: 6, fallback: null, configured: false },
    '没有存储项时就是默认 6 个月，且「未配置」（不覆盖层自己的策略）',
  );

  const saved = retention.saveRetention(12, storage);
  assert.equal(saved.ok, true);
  assert.equal(storage.data[KEY], '12', `写入现有 nini.* 存储键（${KEY}）`);
  retention.resetRetentionForTests();
  assert.equal(retention.readRetention(storage).retention, 12, '从同一键读回');

  const rejected = retention.saveRetention(1, storage);
  assert.equal(rejected.ok, false);
  assert.equal(storage.data[KEY], '12', '被拒的 1 个月不许改写已有设置');

  // 存入坏值：读的时候回落 6，并报告 invalid（不是抛错，也不是 NaN）。
  storage.data[KEY] = 'abc';
  retention.resetRetentionForTests();
  assert.deepEqual(retention.readRetention(storage), {
    retention: 6,
    fallback: 'invalid',
    configured: true,
  });

  retention.saveRetention('permanent', storage);
  assert.equal(storage.data[KEY], 'permanent');
  retention.resetRetentionForTests();
  assert.equal(retention.readRetention(storage).retention, 'permanent');

  // `retentionPolicyInput()` 就是启动时注入 `syncPolicy` 的形状。
  retention.resetRetentionForTests();
  retention.saveRetention(3, storage);
  assert.deepEqual(retention.retentionPolicyInput(), { retentionMonths: 3 });
});

/* =============================================================== B. 默认值 */

test('B1. 默认 6 个月：5 个月前的正文还在，7 个月前的被清理', async () => {
  resetStore();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  await local.write(bundle(A));
  assert.equal(retention.readRetention().retention, 6, '未设置时默认 6');

  local.advance(5 * MONTH_MS);
  assert.equal(await useStore.getState().pruneLocalBodies(), 0, '5 个月 < 6 个月：不清理');
  assert.equal((await local.layer.readSession(A)).messages.length, 1);

  local.advance(2 * MONTH_MS);
  assert.equal(await useStore.getState().pruneLocalBodies(), 1, '7 个月 > 6 个月：整会话清理');
  assert.equal((await local.layer.readSession(A)).messages.length, 0);
  await local.close();
});

/* ================================================= B. permanent + 体积上限 */

test('B2. permanent：120 个月前的正文仍在（不按时间清理）', async () => {
  resetStore();
  const local = await localLayer();
  tap.setLocalReadProvider(local.provider);
  await local.write(bundle(A));

  const saved = await useStore.getState().setLocalRetention('permanent');
  assert.equal(saved.ok, true);
  local.advance(120 * MONTH_MS);
  assert.equal(await useStore.getState().pruneLocalBodies(), 0, '永久保留不按时间淘汰');
  assert.equal((await local.layer.readSession(A)).messages.length, 1, '120 个月前的正文仍在');
  await local.close();
});

test('B3. permanent 不是「无限占盘」：体积上限仍然生效（reason=bytes）', async () => {
  resetStore();
  // 容量 1 字节 = 任何正文都超限；保留期设为永久，只能由体积这条规则淘汰。
  const local = await localLayer({ retentionMonths: 'permanent', maxBytes: 1 });
  tap.setLocalReadProvider(local.provider);
  await local.write(bundle(A));

  const report = await local.layer.evictBodies({ policy: { retentionMonths: 'permanent' } });
  assert.deepEqual(report.evicted, [A]);
  assert.equal(report.reasons[A], 'bytes', '按体积淘汰，不是按时间');
  assert.equal((await local.layer.readSession(A)).messages.length, 0);
  await local.close();
});

/* ============================================================ B. 墓碑语义 */

test('B4. 墓碑不被内容保留期删除：permanent 与 3 个月两种设置下都保留', async () => {
  for (const setting of ['permanent', 3]) {
    retention.resetRetentionForTests();
    resetStore();
    const local = await localLayer();
    tap.setLocalReadProvider(local.provider);

    // 一场会话：一条正常消息 + 一条墓碑消息（`deleted: 1`）。
    await local.write(
      bundle(A, {
        extraMessages: [
          { id: 'msg_tomb', session_id: A, session: A, role: 'user', created_at: NOW, deleted: 1 },
        ],
      }),
    );
    assert.equal(retention.saveRetention(setting).ok, true, `${setting} 是合法设置`);
    local.advance(4 * MONTH_MS); // 3 个月设置的正文已过期；永久设置不按时间清理

    const evicted = await useStore.getState().pruneLocalBodies();
    if (setting === 3) {
      assert.equal(evicted, 1, '3 个月：正文整会话被清理');
      assert.equal(await local.storage.for('host0').get('messages', `msg_${A}_1`), undefined);
    } else {
      assert.equal(evicted, 0, 'permanent：不按时间清理');
      assert.ok(await local.storage.for('host0').get('messages', `msg_${A}_1`));
    }
    // 两种设置下墓碑都在：它归 7 天双水位（application/retention.ts）管，不归本卡。
    assert.ok(await local.storage.for('host0').get('messages', 'msg_tomb'), `${setting}：墓碑仍在`);
    await local.close();
  }
});

/* ==================================================== C. 改设置不重启生效 */

test('C1. 改设置后同一 run 内第二次 purge 用新值（不重开库、不刷新页面）', async () => {
  resetStore();
  // 开库时的策略是 6 个月 —— 之后一直不变（`syncPolicy` 仍是 6 就是证据）。
  const local = await localLayer({ retentionMonths: 6 });
  tap.setLocalReadProvider(local.provider);
  await local.write(bundle(A));
  local.advance(4 * MONTH_MS);

  // 第一次 purge：仍按开库值 6 个月，4 个月前的正文留下。
  assert.equal(await useStore.getState().pruneLocalBodies(), 0);
  assert.equal((await local.layer.readSession(A)).messages.length, 1);
  assert.equal(local.layer.syncPolicy.retentionMonths, 6, '库没有被重开');

  // 改成 3 个月：立即对已打开的库生效（同一次运行，无刷新）。
  const saved = await useStore.getState().setLocalRetention(3);
  assert.equal(saved.ok, true);
  assert.equal(
    (await local.layer.readSession(A)).messages.length,
    0,
    '新值立即淘汰 4 个月前的正文',
  );
  assert.equal(local.layer.syncPolicy.retentionMonths, 6, '仍然是同一个打开着的库');

  // 反向：改成 permanent 后，再放 120 个月也不淘汰。
  await local.write(bundle(B));
  const permanent = await useStore.getState().setLocalRetention('permanent');
  assert.equal(permanent.ok, true);
  local.advance(120 * MONTH_MS);
  assert.equal(await useStore.getState().pruneLocalBodies(), 0);
  assert.equal((await local.layer.readSession(B)).messages.length, 1);

  // 再回到 3 个月：第二次 purge 用新值，120 个月前的正文被清理。
  const back = await useStore.getState().setLocalRetention(3);
  assert.equal(back.ok, true);
  assert.equal((await local.layer.readSession(B)).messages.length, 0);
  await local.close();
});

/* ====================================================== C. store 拒绝 <3 */

test('C2. store：setLocalRetention(<3) 被拒且不改设置、不清理', async () => {
  resetStore();
  const local = await localLayer({ retentionMonths: 3 });
  tap.setLocalReadProvider(local.provider);
  await local.write(bundle(A));

  const result = await useStore.getState().setLocalRetention(2);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'below-min');
  assert.equal(result.minimum, 3);
  assert.equal(retention.readRetention().retention, 6, '被拒后仍是默认 6（没有被写成 2）');
  assert.equal((await local.layer.readSession(A)).messages.length, 1, '被拒的调用不触发清理');
  await local.close();
});

/* ================================================= D. UI + 启动注入（源码） */

const readSource = (relative) => readFileSync(path.resolve(webDir, relative), 'utf8');

test('D1. 设置面板有「本地保留期」入口，UI 把 <3 的拒绝文案渲染出来', () => {
  const dialog = readSource('src/components/SettingsPage.tsx');
  assert.match(dialog, /data-testid="settings-retention-row"/, '设置里有这一项');
  assert.match(dialog, /data-testid="retention-months"/, '月份输入');
  assert.match(dialog, /min=\{RETENTION_MIN_MONTHS\}/, '输入框下限 = 3');
  // T762 — 永久保留的**开关**在存储段（App 的落点），仍是两步确认（DangerAction）。
  assert.match(dialog, /testId="settings-retention-permanent"/, '永久保留开关在存储段');
  assert.doesNotMatch(dialog, /retention-permanent-jump/, '存储段不再跳去 danger（段已删）');
  const storageAt = dialog.indexOf("section === 'storage'");
  const connectorsAt = dialog.indexOf("section === 'connectors'", storageAt);
  assert.ok(storageAt > 0 && connectorsAt > storageAt, 'storage block not found');
  assert.match(
    dialog.slice(storageAt, connectorsAt),
    /testId="settings-retention-permanent"/,
    '永久保留控件在 storage 段里',
  );
  assert.match(dialog, /settings\.localRetention\.belowMin/, '拒绝时用点名下限的文案（UI 层校验）');
  assert.match(dialog, /settings\.danger\.permanentHint/, 'permanent 说明体积上限仍生效');
  // UI 的保存入口就是那个会拒绝的 store action（不是直接把 1 写成 3）。
  assert.match(dialog, /setLocalRetention\(/);
});

test('D2. 启动时把设置注入 syncPolicy；两种语言的文案都在', () => {
  const app = readSource('src/App.tsx');
  assert.match(app, /syncPolicy: retentionPolicyInput\(\)/, '开库时读设置注入策略');
  assert.match(app, /from '\.\/lib\/retentionSetting'/, '读取路径是 lib/retentionSetting');

  const copy = readSource('src/lib/i18n.ts');
  assert.match(
    copy,
    /'settings\.localRetention\.belowMin': \{\s*zh: '本地保留期不能少于 \{min\} 个月',\s*en: 'Local retention cannot be shorter than \{min\} months',/,
    '错误文案两种语言都说清下限',
  );
  assert.match(
    copy,
    /'settings\.localRetention\.permanentHint'[\s\S]{0,200}体积上限/,
    'permanent 说明体积上限',
  );
});
