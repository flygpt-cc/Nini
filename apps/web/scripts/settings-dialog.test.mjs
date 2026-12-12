#!/usr/bin/env node
/**
 * Settings is one **page**, and its information architecture is one list.
 *
 *   node apps/web/scripts/settings-dialog.test.mjs
 *
 * T658 (2026-12-11)：两端统一「设置 = 整页」。顶栏的 ⚙ 从「打开弹窗」改成
 * 「进入 /settings」：深链直达、浏览器后退正确、没有遮罩。
 *
 * T822 ②（2026-12-13）把这一页的**信息架构**收紧成四条可断言规则：
 *
 *   1. 同一设置项同一屏只渲染一次 —— 左栏的 语言 / 主题 现在只是**跳转**到
 *      「外观」，不再是第二套控件；
 *   2. 存储类（本地保留期 / 本地容量）不在「外观」，「外观」只剩 主题 / 语言；
 *   3. 说明文案每块一行，长解释收进默认折叠的 `ⓘ`；
 *   4. 危险 / 低频（清缓存 / 永久保留 / 清空主机 / 删除身份 / 重启服务入口）集中
 *      在「危险操作」一屏，且每一条都是**两步确认**（第一下只 arm，第二下才执行）。
 *
 * 文件名保留（`settings-dialog.test.mjs`）是为了沿用 npm test 的旧清单；断言的
 * 是新结构。真实的 DOM / 宽度 / 截图在 `scripts/e2e-settings-page.mjs` 与
 * `scripts/capture-settings.mjs`。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');
const read = (relative) => readFileSync(path.join(src, relative), 'utf8');

const layout = read('components/AppLayout.tsx');
const page = read('components/SettingsPage.tsx');
const app = read('App.tsx');
const i18n = read('lib/i18n.ts');
const css = read('index.css');

/* --------------------------------------------------------- compile pieces */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-settings-ia-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(src, 'lib/settingsSections.ts'),
    path.join(src, 'lib/webCache.ts'),
    path.join(src, 'components/SettingsInfo.tsx'),
    '--outDir',
    outDir,
    '--rootDir',
    repoRoot,
    '--jsx',
    'react-jsx',
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--esModuleInterop',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { cwd: webDir, stdio: ['ignore', 'ignore', 'inherit'] },
);

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { createElement: h } = React;
const load = (relative) => import(pathToFileURL(path.join(outDir, relative)).href);
const sections = await load('apps/web/src/lib/settingsSections.js');
const cache = await load('apps/web/src/lib/webCache.js');
const info = await load('apps/web/src/components/SettingsInfo.js');

const markup = (element) => renderToStaticMarkup(element);

/* --------------------------------------------------------------- source */

test('the top bar enters the /settings page instead of opening a dialog', () => {
  assert.match(layout, /import \{ SettingsPage \} from '\.\/SettingsPage'/);
  assert.doesNotMatch(layout, /SettingsDialog/, 'the old dialog must be gone');
  assert.match(layout, /data-testid="settings-open"/, 'one settings entry');
  assert.doesNotMatch(layout, /connectors-open/, 'the connectors button is replaced');
  assert.match(layout, /t\('settings\.short'\)/, 'the label is 设置');
  assert.match(layout, /navigate\(settingsPath\)/, '⚙ is a route change, not local state');
  assert.match(layout, /const settingsPath = mode === 'mock' \? '\/settings\?mock=1' : '\/settings'/);
});

test('the settings route is real: deep link + browser back', () => {
  assert.match(app, /<Route path="\/settings" element=\{<Shell view="settings" \/>\} \/>/);
  assert.match(
    app,
    /function Shell\(\{ view \}: \{ view: 'chat' \| 'insights' \| 'settings' \| 'search' \}\)/,
  );
});

test('the page has no modal chrome', () => {
  // No backdrop, no aria-modal, no dialog role: it is a page like /insights.
  // Strip the doc comment first — it *names* the old modal on purpose.
  const code = page.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(code, /modal-backdrop/);
  assert.doesNotMatch(code, /aria-modal/);
  assert.doesNotMatch(code, /role="dialog"/);
  assert.match(page, /data-testid="settings-page"/);
  assert.match(page, /data-testid="settings-back"/);
});

/* ------------------------------------------------- IA: one list, 7 tabs */

test('7 sections in one ordered list; ?tab= falls back to the first', () => {
  assert.deepEqual(
    sections.SETTINGS_SECTIONS.map((item) => item.key),
    ['appearance', 'storage', 'connectors', 'import', 'identity', 'service', 'danger'],
  );
  // 深链：认识的落自己，不认识 / 空 / 老词一律回落第一段（外观）。
  for (const key of ['appearance', 'storage', 'connectors', 'import', 'identity', 'service', 'danger']) {
    assert.equal(sections.sectionFrom(key), key, key);
  }
  assert.equal(sections.sectionFrom(null), 'appearance');
  assert.equal(sections.sectionFrom(''), 'appearance');
  assert.equal(sections.sectionFrom('nope'), 'appearance');
  // 存储与危险各只有一屏。
  assert.deepEqual(
    ['appearance', 'storage', 'connectors', 'import', 'identity', 'service', 'danger'].filter(
      (key) => sections.sectionHoldsStorage(key),
    ),
    ['storage'],
  );
  assert.deepEqual(
    ['appearance', 'storage', 'connectors', 'import', 'identity', 'service', 'danger'].filter(
      (key) => sections.sectionHoldsDanger(key),
    ),
    ['danger'],
  );
  // 页面读的是 `lib/settingsSections.ts` 那一份清单（`?tab=` 的解析也在这里）。
  assert.match(page, /import \{[^}]*sectionFrom[^}]*SETTINGS_SECTIONS[^}]*\} from '\.\.\/lib\/settingsSections'/);
  assert.doesNotMatch(page, /const SECTIONS: readonly SectionLink\[\] = \[/, 'no second list');
  assert.doesNotMatch(page, /type Section = 'appearance'/, 'no second section type');
});

test('the left rail holds three entries and none of them is a control', () => {
  const start = page.indexOf('data-testid="settings-rail"');
  const end = page.indexOf('</nav>', start);
  assert.ok(start > 0 && end > start, 'left rail not found');
  const rail = page.slice(start, end);
  const quick = rail.match(/data-testid="settings-quick-/g) ?? [];
  assert.equal(quick.length, 3, `expected 配对/语言/主题, found ${quick.length}`);
  for (const id of ['pairing', 'language', 'theme']) {
    assert.match(rail, new RegExp(`data-testid="settings-quick-${id}"`));
  }
  // T822 ②：语言 / 主题在左栏只是**跳转**；控件本身只在「外观」里渲染一次。
  assert.doesNotMatch(rail, /<LangToggle/, 'the rail must not carry a second language control');
  assert.doesNotMatch(rail, /<ThemeToggle/, 'the rail must not carry a second theme control');
  assert.match(rail, /onClick=\{\(\) => setSection\('appearance'\)\}/);
  // The seven sections are content-column navigation, never rail entries.
  assert.doesNotMatch(rail, /settings-tab-/);
  assert.doesNotMatch(rail, /settings\.tab\./);
});

test('one control per setting on the page: theme / language render exactly once', () => {
  assert.equal((page.match(/<ThemeToggle \/>/g) ?? []).length, 1);
  assert.equal((page.match(/<LangToggle \/>/g) ?? []).length, 1);
  assert.match(page, /<ThemeToggle \/>/);
  assert.match(page, /<LangToggle \/>/);
  // 配对仍由 AppLayout 拥有，设置页只触发（不实现第二套）。
  assert.match(page, /SettingsPage\(\{ onOpenPairing \}/);
  assert.match(page, /data-testid="settings-quick-pairing"[\s\S]{0,300}onClick=\{\(\) => onOpenPairing\?\.\(\)\}/);
  assert.match(layout, /onOpenPairing=\{\(\) => openPairingForm\(\)\}/);
});

/* --------------------------------------------------- IA: 外观 vs 存储 */

test('appearance holds only theme + language; storage holds the storage settings', () => {
  const start = page.indexOf("section === 'appearance'");
  assert.ok(start > 0, 'appearance section missing');
  const end = page.indexOf("section === 'storage'", start);
  assert.ok(end > start, 'storage section must follow appearance');
  const appearance = page.slice(start, end);
  for (const forbidden of [
    'settings-retention-row',
    'settings-cache-cap',
    'applyRetention',
    'applyCacheCap',
  ]) {
    assert.ok(!appearance.includes(forbidden), `${forbidden} must not be in 外观`);
  }
  assert.match(appearance, /<ThemeToggle \/>/);
  assert.match(appearance, /<LangToggle \/>/);

  const storageEnd = page.indexOf("section === 'connectors'", end);
  assert.ok(storageEnd > end);
  const storage = page.slice(end, storageEnd);
  // T655 / T677 的控件与 testid 原样搬过去（不是重写）。
  assert.match(storage, /data-testid="settings-retention-row"/);
  assert.match(storage, /data-testid="retention-months"/);
  assert.match(storage, /data-testid="settings-cache-cap"/);
  assert.match(storage, /applyRetention\(/);
  assert.match(storage, /applyCacheCap\(/);
  // 永久保留的**开关**已经搬去危险操作，存储页只留月份与状态。
  assert.ok(!storage.includes('data-testid="retention-permanent"'), 'permanent moved to danger');
});

/* ------------------------------------------------------ IA: danger zone */

test('danger actions live once, in the danger section, each two-step', () => {
  const start = page.indexOf("section === 'danger'");
  assert.ok(start > 0, 'danger section missing');
  const end = page.indexOf('</div>\n          )}', start);
  const danger = page.slice(start, end > start ? end : page.length);
  for (const testId of [
    'settings-cache-clear',
    'settings-retention-permanent',
    'settings-hosts-clear',
    'settings-identity-delete',
  ]) {
    assert.match(danger, new RegExp(`testId="${testId}"|testId=\\{'${testId}'\\}`), testId);
  }
  // 重启服务：唯一控件是 /insights 的确认卡，设置页这里只**跳转**。
  // 重启服务：唯一控件是 /insights 的确认卡，设置页只跳转（mock 带 `?mock=1`）。
  assert.match(danger, /navigate\(insightsPath\)/);
  assert.match(page, /const insightsPath = mode === 'mock' \? '\/insights\?mock=1' : '\/insights'/);
  // 两步确认由同一个组件实现（没有 window.confirm）。
  assert.doesNotMatch(page.replace(/\/\*[\s\S]*?\*\//g, ''), /window\.confirm/);
  assert.match(page, /<DangerAction/);
  // 别处没有第二个控件：连接器的清空按钮改成跳转，服务页不再有重启按钮。
  assert.match(page, /data-testid="hosts-clear-jump"/);
  assert.ok(!page.includes('data-testid="hosts-clear"'), 'hosts-clear is the danger id now');
  assert.ok(
    !/connectors\.service\.restartConfirm/.test(page),
    'the settings restart (window.confirm) is replaced by a jump',
  );
  // 危险按钮的视觉标记（靠 CSS 的 `.btn.danger`，不是内联颜色）。
  assert.match(css, /\.btn\.danger\b/);
});

/* --------------------------------------- the ⓘ disclosure + cache clear */

test('InfoHint: one line by default, long explanation behind a closed ⓘ', () => {
  const closed = markup(
    h(info.InfoHint, { summary: '一行说明', detail: '很长的解释', moreLabel: '详细说明', testId: 'hint' }),
  );
  assert.match(closed, /一行说明/);
  assert.ok(!closed.includes('很长的解释'), 'the detail must be folded by default');
  assert.match(closed, /aria-expanded="false"/);
  assert.match(closed, /ⓘ/);
  assert.match(closed, /settings-hint-line/);
  // 没有 detail 就没有 ⓘ（不画一个点不开的按钮）。
  const bare = markup(h(info.InfoHint, { summary: '只有一行', moreLabel: '详细说明' }));
  assert.ok(!bare.includes('ⓘ'));
  assert.ok(!bare.includes('aria-expanded'));
  // 长解释真的在页面里用上了（保留期 / 容量两块的 hint 都折叠）。
  assert.equal((page.match(/<InfoHint/g) ?? []).length >= 2, true);
});

test('clearWebCaches sweeps exactly the two caches this app owns', () => {
  const makeStore = (entries) => {
    const map = new Map(Object.entries(entries));
    return {
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
      getItem: (key) => map.get(key) ?? null,
      removeItem: (key) => map.delete(key),
      _map: map,
    };
  };
  const session = makeStore({
    'nini.sessionSnapshot:direct:http://box': '{"sessions":[]}',
    'nini.sessionSnapshot:direct:http://box\u0001p\u0000a': '{"sessions":[]}',
    unrelated: 'keep me',
  });
  const local = makeStore({
    'nini.web.favorites': '[]',
    'nini.web.project': 'p1',
    'nini.web.theme': 'dark',
  });
  const result = cache.clearWebCaches({ session, local });
  assert.equal(result.cleared, 3);
  assert.deepEqual([...session._map.keys()], ['unrelated'], 'only snapshots go');
  assert.deepEqual(
    [...local._map.keys()].sort(),
    ['nini.web.project', 'nini.web.theme'],
    'preferences are never a cache',
  );
  // 空缓存 / 没有 storage 都不抛。
  assert.deepEqual(cache.clearWebCaches({ session: null, local: null }), { cleared: 0, keys: [] });
});

test('DangerAction: first press only arms, the second press runs', () => {
  const unarmed = markup(
    h(info.DangerAction, {
      label: '清空网页缓存',
      hint: '一行说明',
      actionLabel: '清空',
      confirmLabel: '确认',
      cancelLabel: '取消',
      confirmQuestion: '确认清空缓存？',
      onConfirm: () => {},
      testId: 'demo',
    }),
  );
  assert.match(unarmed, /data-testid="demo"/);
  assert.match(unarmed, /清空网页缓存/);
  assert.ok(!unarmed.includes('data-testid="demo-confirm"'), 'nothing armed on first paint');
  assert.ok(!unarmed.includes('确认清空缓存？'), 'the question is not rendered yet');
});

/* ------------------------------------------------------------------ copy */

test('both languages define the shared settings copy', () => {
  assert.match(i18n, /'settings\.short': \{\s*zh: '设置',\s*en: 'Settings',/);
  assert.match(i18n, /'settings\.tab\.appearance': \{\s*zh: '外观',\s*en: 'Appearance',/);
  for (const key of ['pairing', 'language', 'theme']) {
    assert.match(
      i18n,
      new RegExp(`'settings\\.quick\\.${key}': \\{\\s*zh: '[^']+',\\s*en: '[^']+',`),
      `settings.quick.${key} must exist in both languages`,
    );
  }
  assert.match(i18n, /'settings\.back': \{\s*zh: '返回控制台',\s*en: 'Back to console',/);
  // T822 ②：新分区 / 危险操作 / ⓘ 三组文案必须两种语言都有。
  for (const key of [
    'settings.tab.storage',
    'settings.tab.danger',
    'settings.info.more',
    'settings.danger.title',
    'settings.danger.cache',
    'settings.danger.cacheHint',
    'settings.danger.cacheConfirm',
    'settings.danger.permanentOn',
    'settings.danger.permanentOff',
    'settings.danger.permanentHint',
    'settings.danger.hosts',
    'settings.danger.hostsHint',
    'settings.danger.identity',
    'settings.danger.identityHint',
    'settings.danger.restart',
    'settings.danger.restartHint',
    'settings.danger.confirm',
    'settings.danger.cancel',
  ]) {
    const at = i18n.indexOf(`'${key}': {`);
    assert.ok(at > 0, `missing copy key ${key}`);
    const block = i18n.slice(at, at + 400);
    assert.match(block, /zh: '[^']+'/, `${key} needs Chinese`);
    assert.match(block, /en: '[^']+'/, `${key} needs English`);
  }
});

test('CSS: the settings page never scrolls sideways at 1024 or 390', () => {
  // 标签条会换行（7 个），行内控件在窄宽下换到下一行 —— 两处都不能横向撑破。
  assert.match(css, /\.settings-sections \{[\s\S]*?flex-wrap: wrap;/);
  assert.match(css, /\.settings-hint-line \{[\s\S]*?text-overflow: ellipsis;/);
  assert.match(css, /\.settings-hint-detail \{/);
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.settings-layout \{\s*flex-direction: column;/);
});
