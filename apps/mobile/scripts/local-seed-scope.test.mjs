#!/usr/bin/env node
/**
 * T1409 — 离线时项目筛选下用本地库 seed 会话列表（纯判据 + 接线）。
 *
 *   node apps/mobile/scripts/local-seed-scope.test.mjs
 *
 * 背景：本地行 schema 没有 `project_id`，所以在线时项目筛选的列表只信服务端
 * 第一页。可一旦连接断了（`offline` / `error`），那一页永远不来 —— 列表会
 * 一直是空的。T1409 把这条 gate 放宽在「离线态」上，并让界面明说「项目筛选
 * 未生效」。这里钉住：
 *
 *   1. 离线（`offline` / `error`）+ 选了项目 ⇒ 允许本地 seed；
 *   2. 在线 / 拨号中（`online` / `connecting` / `reconnecting` / `idle`）+
 *      选了项目 ⇒ 不允许（不先闪出未过滤列表）；
 *   3. 离线 + 无项目筛选 ⇒ 允许（原本就允许，不变）；
 *   4. host 不匹配 ⇒ 不允许（T1298 的 `localSeedAllowed` 闸门保持）；
 *   5. 提示行只在「离线 + 项目筛选 + 本地库已开」时出现；
 *   6. StoreProvider / SessionList / 两个列表壳 / i18n 真的接上了。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');

const anchor = await import(pathToFileURL(path.join(appRoot, 'src/local/bootAnchor.ts')).href);
const i18n = await import(pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href);

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const storeSource = read('src/store/StoreProvider.tsx');
const listSource = read('src/components/SessionList.tsx');
const screenSource = read('src/screens/SessionsScreen.tsx');
const sidebarSource = read('src/components/SessionsSidebar.tsx');

const { projectFilterAllowsLocalSeed, localSeedIgnoresProjectFilter, offlinePhaseAllowsUnfilteredSeed } =
  anchor;

/* ------------------------------------- 1. 离线 + 项目筛选 ⇒ 允许本地 seed */

test('T1409: offline / error + a picked project allows the local seed', () => {
  assert.equal(offlinePhaseAllowsUnfilteredSeed('offline'), true);
  assert.equal(offlinePhaseAllowsUnfilteredSeed('error'), true);
  assert.equal(
    projectFilterAllowsLocalSeed({ phase: 'offline', selectedProjectId: 'proj-1' }),
    true,
    'offline: the service first page never lands, local rows are all there is',
  );
  assert.equal(
    projectFilterAllowsLocalSeed({ phase: 'error', selectedProjectId: 'proj-1' }),
    true,
    'error: the connection failed, same fallback',
  );
});

/* -------------------------------- 2. 在线 / 拨号中 + 项目筛选 ⇒ 不允许 */

test('T1409: online or dialling + a picked project keeps the service as the only answer', () => {
  for (const phase of ['online', 'connecting', 'reconnecting', 'idle', null, undefined, '']) {
    assert.equal(
      offlinePhaseAllowsUnfilteredSeed(phase),
      false,
      `${String(phase)} must not relax the project gate`,
    );
    assert.equal(
      projectFilterAllowsLocalSeed({ phase, selectedProjectId: 'proj-1' }),
      false,
      `${String(phase)} + project filter must skip the local seed`,
    );
  }
});

/* --------------------------------------- 3. 无项目筛选 ⇒ 原有行为不变 */

test('T1409: no project filter behaves exactly as before (seed allowed in any phase)', () => {
  for (const phase of ['offline', 'error', 'online', 'connecting', 'reconnecting', 'idle']) {
    for (const selectedProjectId of [null, undefined, '', '  ']) {
      assert.equal(
        projectFilterAllowsLocalSeed({ phase, selectedProjectId }),
        true,
        `${phase} without a project filter keeps the pre-T1409 rule`,
      );
    }
  }
});

/* ----------------------------- 4. host 不匹配 ⇒ 仍然不允许（T1298 保持） */

test('T1409: the host-ownership gate is unchanged — a mismatched host never seeds', () => {
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-A',
      listServerId: null,
      knownServerId: null,
    }),
    true,
    'same host, offline first paint: allowed',
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-B',
      listServerId: null,
      knownServerId: null,
    }),
    false,
    'runtime switched host while the read was in flight',
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-A',
      listServerId: null,
      knownServerId: 'srv-B',
    }),
    false,
    'hello/info already named another host',
  );
});

/* --------------------------------------- 5. 提示行只在真正回退时出现 */

test('T1409: the notice shows only offline + project filter + open local library', () => {
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'offline', selectedProjectId: 'proj-1', localOpen: true }),
    true,
  );
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'error', selectedProjectId: 'proj-1', localOpen: true }),
    true,
  );
  // 在线、没选项目、本地库没开 —— 都不该提示。
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'online', selectedProjectId: 'proj-1', localOpen: true }),
    false,
  );
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'connecting', selectedProjectId: 'proj-1', localOpen: true }),
    false,
  );
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'offline', selectedProjectId: null, localOpen: true }),
    false,
  );
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'offline', selectedProjectId: 'proj-1', localOpen: false }),
    false,
  );
  assert.equal(
    localSeedIgnoresProjectFilter({ phase: 'offline', selectedProjectId: 'proj-1' }),
    false,
    'localOpen absent = no local read = nothing to explain',
  );
});

/* ----------------------------------------------------------- 6. 接线检查 */

test('T1409 wiring: StoreProvider gates the seed with the pure fn and exposes the notice flag', () => {
  assert.match(storeSource, /projectFilterAllowsLocalSeed\(/, 'seed effect uses the pure project gate');
  assert.match(
    storeSource,
    /projectFilterAllowsLocalSeed\(\{\s*phase,\s*selectedProjectId\s*\}\)/,
    'passes the live phase and the picked project',
  );
  assert.equal(
    /if \(selectedProjectId !== null\) return;/.test(storeSource),
    false,
    'the unconditional project gate is gone',
  );
  assert.match(
    storeSource,
    /localSeedIgnoresProjectFilter:\s*localSeedIgnoresProjectFilterNow\(/,
    'StoreValue exposes the notice flag',
  );

  // The flag must be derived from the open local layer.
  const flagBlock = storeSource.slice(
    storeSource.indexOf('localSeedIgnoresProjectFilter: localSeedIgnoresProjectFilterNow('),
  );
  assert.match(
    flagBlock.slice(0, 300),
    /localOpen:\s*localData\.status === 'open'/,
    'notice requires the local library to be open',
  );

  // The seed effect must re-run when `phase` flips (offline → online clears it).
  const seedStart = storeSource.indexOf('T754: the seed now paints');
  assert.ok(seedStart > 0);
  const seedBlock = storeSource.slice(seedStart, storeSource.indexOf('}, [', seedStart));
  assert.match(seedBlock, /projectFilterAllowsLocalSeed\(/, 'gate sits inside the seed effect');
  assert.match(seedBlock, /localSeedAllowed\(/, 'the T1298 host-ownership guard stays');
  assert.match(
    seedBlock,
    /projectFilterAllowsLocalSeed\(\{\s*phase: phaseRef\.current,\s*selectedProjectId: selectedProjectIdRef\.current,?\s*\}\)/,
    'the async read re-checks the live phase/pick before it paints',
  );
  const depsStart = storeSource.indexOf('}, [', seedStart);
  const deps = storeSource.slice(depsStart, storeSource.indexOf('];', depsStart));
  assert.match(deps, /\bphase,/, 'phase is an effect dependency');
});

test('T1409 wiring: SessionList renders the notice and both list shells pass it', () => {
  assert.match(listSource, /notice\?: string \| null;/, 'SessionList takes a notice prop');
  assert.match(listSource, /\{notice \?/, 'the notice row is conditional');
  assert.match(listSource, /testID="session-list-notice"/, 'stable test id for the notice');
  assert.match(listSource, /numberOfLines=\{2\}/, 'notice is one compact line (at most two)');

  for (const [name, source] of [
    ['SessionsScreen', screenSource],
    ['SessionsSidebar', sidebarSource],
  ]) {
    assert.match(
      source,
      /localSeedIgnoresProjectFilter/,
      `${name} reads the notice flag from the store`,
    );
    assert.match(
      source,
      /notice=\{localSeedIgnoresProjectFilter \? t\('mobile\.sessions\.offlineProjectNotice'\) : null\}/,
      `${name} passes the localized notice`,
    );
  }
});

test('T1409: the notice copy exists in zh and en', () => {
  i18n.setLang('zh');
  assert.equal(i18n.t('mobile.sessions.offlineProjectNotice'), '离线：显示全部本地缓存会话，项目筛选未生效');
  i18n.setLang('en');
  assert.match(i18n.t('mobile.sessions.offlineProjectNotice'), /Offline:.*project filter is not applied/);
  i18n.setLang('zh');
});
