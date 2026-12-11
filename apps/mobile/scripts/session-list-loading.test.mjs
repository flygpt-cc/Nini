#!/usr/bin/env node
/**
 * Mobile session list first paint — 首屏加载态 vs. 空态（no device）。
 *
 *   node apps/mobile/scripts/session-list-loading.test.mjs
 *
 * 用户原话（2026-12-11）：「首次进入要有加载状态，不要直接显示空列表状态」。
 *
 * 手机端原来的 `ListEmptyComponent` 无条件画 `emptyTitle / emptyBody`：首屏请求
 * 还在飞时 `state.sessions` 天然是空的，于是「正在拉第一页」长得跟「你还没有
 * 任何会话」一模一样。
 *
 * 这里钉住：
 *   1. 占位判定（`src/sessions/listPlaceholder.ts`）：0 行 + 未 hydrate ⇒
 *      `loading`，绝不 `empty`；落地且 0 条才是 `empty`；搜索筛没是
 *      `search-empty`；
 *   2. 接线：`SessionList` 用 `hydrated` 而不是 `loadingMore` 决定首屏；
 *      `StoreProvider` 的首屏标志来自 scope 的 `onPage(first)` / `onReset`；
 *      两个调用方（手机 screen + iPad sidebar）都把标志传下去。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-list-loading-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const tsconfigPath = path.join(outDir, 'tsconfig.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [path.join(appRoot, 'src', 'sessions', 'listPlaceholder.ts')],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

const require = createRequire(import.meta.url);
const { sessionListPlaceholder } = require(
  path.join(outDir, 'build/apps/mobile/src/sessions/listPlaceholder.js'),
);

const read = (rel) => readFileSync(path.join(appRoot, rel), 'utf8');

/* ------------------------------------------------------------ 1. 占位判定 */

test('0 rows + first page still in flight ⇒ loading, never empty', () => {
  const base = { rowCount: 0, firstPageInFlight: true, searching: false };
  assert.equal(sessionListPlaceholder(base), 'loading');
  // 一句搜索词不能把「还没读到」说成「没有匹配」。
  assert.equal(sessionListPlaceholder({ ...base, searching: true }), 'loading');
});

test('after the first page: 0 rows ⇒ empty, search keeps its own branch', () => {
  const base = { rowCount: 0, firstPageInFlight: false, searching: false };
  assert.equal(sessionListPlaceholder(base), 'empty');
  // 未连接（没有请求在飞）不转圈：仍是空态，文案由 `sessionEmptyCopy` 决定。
  assert.notEqual(sessionListPlaceholder(base), 'loading');
  assert.equal(sessionListPlaceholder({ ...base, searching: true }), 'search-empty');
  // 有行 ⇒ 不画占位。
  assert.equal(sessionListPlaceholder({ ...base, rowCount: 4 }), null);
});

/* --------------------------------------------------------------- 2. 接线 */

test('SessionList: the empty slot is decided by `hydrated`, not by `loadingMore`', () => {
  const list = read('src/components/SessionList.tsx');

  assert.match(list, /sessionListPlaceholder\(\{/, '占位来自 sessions/listPlaceholder.ts');
  assert.match(list, /rowCount: filtered\.sessions\.length \+ filtered\.pinned\.length/);
  assert.match(list, /hydrated,/, 'SessionList 必须接收首屏标志');
  assert.match(
    list,
    /firstPageInFlight: !hydrated && writable/,
    '未连接时没有请求在飞：不转圈，走「等待连接」空态',
  );
  // 首屏加载行：ActivityIndicator + 文案，不是 emptyTitle。
  assert.match(list, /testID="session-list-loading"/);
  assert.match(
    list,
    /placeholder === 'loading'[\s\S]{0,400}ActivityIndicator[\s\S]{0,200}sessions\.loadingFirst/,
    '加载行 = spinner + 「正在加载会话…」',
  );
  // 空态只在请求落地后出现（`emptyTitle` 不再无条件渲染）。
  assert.equal(
    /ListEmptyComponent=\{\s*<View style=\{styles\.empty\}>\s*<Text style=\{styles\.emptyTitle\}>\{empty\.title\}/.test(
      list,
    ),
    false,
    'ListEmptyComponent 不能无条件画 emptyTitle',
  );
});

test('StoreProvider: the flag is set by the scope first page / reset, cleared on disconnect', () => {
  const store = read('src/store/StoreProvider.tsx');
  assert.match(store, /const \[sessionsHydrated, setSessionsHydrated\] = useState\(false\)/);
  // 写入口：首屏落地 / 首屏失败 / 作用域重置 / 断线。
  assert.match(store, /onPage: \(page, info\) => \{[\s\S]{0,300}setSessionsHydrated\(true\)/);
  assert.match(store, /onReset: \(\) => \{[\s\S]{0,300}setSessionsHydrated\(false\)/);
  assert.match(store, /onError: \(error\) => \{[\s\S]{0,300}setSessionsHydrated\(true\)/);
  assert.match(
    store,
    /setSessionLoadMoreError\(null\);\s*\n\s*\/\/[^\n]*\n\s*setSessionsHydrated\(false\)/,
  );
  // 暴露给屏幕。
  assert.match(store, /sessionsHydrated,\s*\n\s*permissionFlash,/);
});

test('both list shells pass the flag down (phone screen + iPad sidebar)', () => {
  for (const rel of ['src/screens/SessionsScreen.tsx', 'src/components/SessionsSidebar.tsx']) {
    const source = read(rel);
    assert.match(source, /hydrated=\{sessionsHydrated\}/, `${rel} 必须传 hydrated`);
  }
});
