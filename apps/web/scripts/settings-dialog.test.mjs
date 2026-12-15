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

import { compileForNode } from './lib/compile-ts.mjs';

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
  assert.match(
    layout,
    /const settingsPath = mode === 'mock' \? '\/settings\?mock=1' : '\/settings'/,
  );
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

/* ------------------------------------------------- IA: one list, 6 tabs */

test('6 sections in one ordered list (same order as the App); ?tab= falls back to the first', () => {
  assert.deepEqual(
    sections.SETTINGS_SECTIONS.map((item) => item.key),
    ['appearance', 'storage', 'connectors', 'import', 'identity', 'service'],
  );
  // 深链：认识的落自己，不认识 / 空 / 老词一律回落第一段（外观）。
  for (const key of ['appearance', 'storage', 'connectors', 'import', 'identity', 'service']) {
    assert.equal(sections.sectionFrom(key), key, key);
  }
  assert.equal(sections.sectionFrom(null), 'appearance');
  assert.equal(sections.sectionFrom(''), 'appearance');
  assert.equal(sections.sectionFrom('nope'), 'appearance');
  // T762 — 退役的 `danger` 段落回落到第一段（外观）。
  assert.equal(sections.sectionFrom('danger'), 'appearance');
  // 存储只有一屏。
  assert.deepEqual(
    ['appearance', 'storage', 'connectors', 'import', 'identity', 'service'].filter((key) =>
      sections.sectionHoldsStorage(key),
    ),
    ['storage'],
  );
  // 页面读的是 `lib/settingsSections.ts` 那一份清单（`?tab=` 的解析也在这里）。
  assert.match(
    page,
    /import \{[^}]*sectionFrom[^}]*visibleSettingsSections[^}]*\} from '\.\.\/lib\/settingsSections'/,
  );
  assert.doesNotMatch(page, /const SECTIONS: readonly SectionLink\[\] = \[/, 'no second list');
  assert.doesNotMatch(page, /type Section = 'appearance'/, 'no second section type');
});

test('T1301 super-admin gate: host/admin see import+identity; member and unknown hide them', () => {
  assert.equal(sections.isSuperAdminRole('host'), true);
  assert.equal(sections.isSuperAdminRole('admin'), true);
  assert.equal(sections.isSuperAdminRole('member'), false);
  // Fail closed on an old daemon / missing actor_role / unknown role.
  assert.equal(sections.isSuperAdminRole(undefined), false);
  assert.equal(sections.isSuperAdminRole(null), false);
  assert.equal(sections.isSuperAdminRole('owner'), false);

  const all = ['appearance', 'storage', 'connectors', 'import', 'identity', 'service'];
  const keys = (role) => sections.visibleSettingsSections(role).map((item) => item.key);
  assert.deepEqual(keys('host'), all);
  assert.deepEqual(keys('admin'), all);
  assert.deepEqual(keys('member'), ['appearance', 'storage', 'connectors', 'service']);
  assert.deepEqual(keys(undefined), ['appearance', 'storage', 'connectors', 'service']);

  // Deep links to a hidden section fall back to the first legal section.
  assert.equal(sections.sectionFrom('import', 'host'), 'import');
  assert.equal(sections.sectionFrom('identity', 'admin'), 'identity');
  assert.equal(sections.sectionFrom('import', 'member'), 'appearance');
  assert.equal(sections.sectionFrom('identity', 'member'), 'appearance');
  assert.equal(sections.sectionFrom('service', 'member'), 'service');
  assert.equal(sections.sectionFrom('import', undefined), 'appearance');

  // The page derives the rendered section from the role instead of painting a
  // hidden deep link, drops hidden tabs, hides the restart row and filters search.
  assert.match(page, /const actorRole = useStore\(\(state\) => state\.server\?\.actor_role\)/);
  assert.match(page, /isSuperAdminRole\(actorRole\)/);
  assert.match(page, /visibleSettingsSections\(actorRole\)/);
  assert.match(page, /const section = visibleSections\.some/);
  assert.match(page, /visibleSections\.map\(\(item\) => \{/);
  assert.match(page, /searchSettings\(searchQuery, \{ superAdmin \}\)/);
  assert.match(page, /\{superAdmin && \(\s*<div[^>]*data-testid="settings-restart"/);
  assert.match(page, /if \(superAdmin\) \{\s*void loadStatus/);
});

test('the left rail is gone (T762): theme / language live only in 外观', () => {
  // T762 — 用户拍板「Web 对齐 App」；App 在 T761 已删掉整条左栏，这里跟着删。
  assert.doesNotMatch(page, /data-testid="settings-rail"/, 'the left rail must be removed');
  assert.doesNotMatch(page, /settings-quick-pairing/);
  assert.doesNotMatch(page, /settings-quick-language/);
  assert.doesNotMatch(page, /settings-quick-theme/);
  // 删 rail 不丢入口：语言 / 主题的唯一控件仍在「外观」里。
  const start = page.indexOf("section === 'appearance'");
  const end = page.indexOf("section === 'storage'", start);
  assert.ok(start > 0 && end > start, 'appearance section not found');
  const appearance = page.slice(start, end);
  assert.match(appearance, /<ThemeToggle \/>/);
  assert.match(appearance, /<LangToggle \/>/);
});

test('one control per setting on the page: theme / language render exactly once', () => {
  assert.equal((page.match(/<ThemeToggle \/>/g) ?? []).length, 1);
  assert.equal((page.match(/<LangToggle \/>/g) ?? []).length, 1);
  assert.match(page, /<ThemeToggle \/>/);
  assert.match(page, /<LangToggle \/>/);
  // 配对入口现在在「服务」段（App 的 settings-pairing-row），点它触发现有流程；
  // 设置页不实现第二套配对。
  assert.match(page, /SettingsPage\(\{ onOpenPairing \}/);
  const serviceStart = page.indexOf("section === 'service'");
  const pairingAt = page.indexOf('data-testid="settings-pairing-row"');
  assert.ok(serviceStart > 0 && pairingAt > serviceStart, 'pairing entry must live in 服务');
  assert.equal(
    (page.match(/data-testid="settings-pairing-row"/g) ?? []).length,
    1,
    'one pairing entry',
  );
  assert.match(
    page,
    /data-testid="settings-pairing-row"[\s\S]{0,300}onClick=\{\(\) => onOpenPairing\?\.\(\)\}/,
  );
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

/* ------------------------------------------------------ IA: danger items */

test('danger / low-frequency items live in the section the App puts them in, each two-step', () => {
  // T762 — there is no dedicated `danger` section any more.
  assert.doesNotMatch(page, /section === 'danger'/);
  assert.doesNotMatch(page, /data-testid="settings-danger"/);

  // 清空界面缓存 + 重启入口 → 服务（App 的服务段 danger block）。
  const serviceStart = page.indexOf("section === 'service'");
  assert.ok(serviceStart > 0, 'service section missing');
  const service = page.slice(serviceStart);
  assert.match(service, /testId="settings-cache-clear"/);
  assert.match(service, /data-testid="settings-restart-jump"/);
  assert.match(service, /navigate\(insightsPath\)/);
  assert.match(page, /const insightsPath = mode === 'mock' \? '\/insights\?mock=1' : '\/insights'/);

  // 永久保留 → 存储（App 的存储段）。
  const storageStart = page.indexOf("section === 'storage'");
  const storage = page.slice(storageStart, page.indexOf("section === 'connectors'", storageStart));
  assert.match(storage, /testId="settings-retention-permanent"/);

  // 删除身份 → 身份段（App 的身份段）。
  const identityStart = page.indexOf("section === 'identity'");
  const identity = page.slice(identityStart, serviceStart);
  assert.match(identity, /testId="settings-identity-delete"/);

  // 清空主机清单（App 无此项）→ 连接器段，紧挨主机列表。
  const connectorsStart = page.indexOf("section === 'connectors'");
  const connectors = page.slice(
    connectorsStart,
    page.indexOf("section === 'import'", connectorsStart),
  );
  assert.match(connectors, /testId="settings-hosts-clear"/);
  assert.match(connectors, /data-testid="settings-hosts"/, 'the clear sits by the host list');

  // 每一项仍是两步确认（同一个 DangerAction），没有 window.confirm。
  assert.doesNotMatch(page.replace(/\/\*[\s\S]*?\*\//g, ''), /window\.confirm/);
  assert.match(page, /<DangerAction/);
  // 旧的「跳去 danger」按钮全部消失（同一项只有一个控件）。
  assert.ok(!page.includes('data-testid="retention-permanent-jump"'));
  assert.ok(!page.includes('data-testid="hosts-clear-jump"'));
  assert.ok(!page.includes('data-testid="service-restart-jump"'));
  // 危险按钮的视觉标记（靠 CSS 的 `.btn.danger`，不是内联颜色）。
  assert.match(css, /\.btn\.danger\b/);
});

/* --------------------------------------- the ⓘ disclosure + cache clear */

test('InfoHint: one line by default, long explanation behind a closed ⓘ', () => {
  const closed = markup(
    h(info.InfoHint, {
      summary: '一行说明',
      detail: '很长的解释',
      moreLabel: '详细说明',
      testId: 'hint',
    }),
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

test('T841 clearWebCaches is wired to a fresh capability probe and the memory tier', () => {
  // The list of what a clear may remove lives in `lib/webCache.ts` (T830); this
  // page only answers the two inputs it alone knows:
  //   · does the daemon own favourites *right now*? — T841 re-probes
  //     `GET /api/info` (cache:false) at click time; the cached `favoritesRemote`
  //     marker can be stale during a daemon downgrade;
  //   · the in-process snapshot map (the storage sweep cannot enumerate it).
  assert.match(page, /probeFavoritesServerOwned/);
  assert.match(page, /favoritesServerOwned: favoritesOwned|favoritesServerOwned/);
  assert.match(page, /forgetSnapshot: \(\) => clearSessionSnapshot\(\)/);
  assert.match(page, /import \{ clearSessionSnapshot \} from '\.\.\/lib\/sessionSnapshot'/);
  assert.doesNotMatch(
    page.replace(/\/\*[\s\S]*?\*\//g, ''),
    /favoritesServerOwned:\s*favoritesRemote/,
    'the cached marker must not decide the clear (T841)',
  );
  assert.doesNotMatch(
    page,
    /const favoritesRemote = useStore\(\(state\) => state\.favoritesRemote\)/,
    'the settings page no longer reads the cached marker for the clear',
  );
  assert.match(page, /cache:\s*false/, 'probe bypasses the /api/info GET cache');
  assert.match(
    page,
    /AbortSignal\.timeout/,
    'probe has its own timeout so a hung daemon cannot block',
  );
  assert.doesNotMatch(
    page.replace(/\/\*[\s\S]*?\*\//g, ''),
    /removeItem\(/,
    'the page must not hand-pick keys; the clear list is webCache.ts',
  );
});

test('DangerAction: first press only arms, the second press runs', () => {
  const unarmed = markup(
    h(info.DangerAction, {
      label: '清空界面缓存',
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
  assert.match(unarmed, /清空界面缓存/);
  assert.ok(!unarmed.includes('data-testid="demo-confirm"'), 'nothing armed on first paint');
  assert.ok(!unarmed.includes('确认清空缓存？'), 'the question is not rendered yet');
});

/* ------------------------------------------------------------------ copy */

test('both languages define the shared settings copy', () => {
  assert.match(i18n, /'settings\.short': \{\s*zh: '设置',\s*en: 'Settings',/);
  assert.match(i18n, /'settings\.tab\.appearance': \{\s*zh: '外观',\s*en: 'Appearance',/);
  // T1010 — 左栏删除（T762）后这些键在源码里 0 引用，中英成对删除；
  // 下面反向断言它们不许回来（否则又会出现「删了左栏还留着文案」的死键）。
  for (const dead of [
    'settings.railAria',
    'settings.quick.pairing',
    'settings.quick.pairingHint',
    'settings.quick.language',
    'settings.quick.languageHint',
    'settings.quick.theme',
    'settings.quick.themeHint',
    'settings.quick.jumpHint',
    'settings.tab.danger',
  ]) {
    assert.equal(
      i18n.includes(`'${dead}':`),
      false,
      `${dead} has no remaining reference and must stay deleted`,
    );
  }
  assert.match(i18n, /'settings\.back': \{\s*zh: '返回控制台',\s*en: 'Back to console',/);
  // T822 ②：新分区 / 危险操作 / ⓘ 三组文案必须两种语言都有。
  for (const key of [
    'settings.tab.storage',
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
  assert.match(
    css,
    /@media \(max-width: 900px\) \{\s*\.settings-layout \{\s*flex-direction: column;/,
  );
});

test('CSS: 窄屏单列按页宽排版，危险提示可折行（T1045）', () => {
  // T1045 — 两条都是「没有横向滚动条」的必要条件，去掉任一条 390 就会 576 vs 390：
  //   ① 列向下 `align-items: flex-start` 让内容列按 max-content 定宽（一条 nowrap
  //      的提示就能撑到 562），单列必须 stretch 回页宽；
  //   ② 提示本身在窄屏必须允许折行（nowrap + ellipsis 会把尾巴裁掉，而重启那条
  //      连 title 都没有，触屏没有 hover 可救）。
  // 只落 ≤900 断点：≥901 是 row 方向 / 文本列有 736px，桌面几何不动。
  assert.match(
    css,
    /@media \(max-width: 900px\) \{\s*\.settings-layout \{\s*flex-direction: column;[^}]*align-items: stretch;/,
    '≤900 的单列布局必须 align-items: stretch（否则内容列按 max-content 定宽）',
  );
  assert.match(
    css,
    /@media \(max-width: 900px\) \{\s*\.settings-danger-hint \{\s*white-space: normal;/,
    '≤900 的危险提示必须折行（nowrap + ellipsis 会丢文字）',
  );
  // 折行不等于允许溢出：不允许用 overflow-x: hidden 把横向溢出藏起来。
  assert.doesNotMatch(
    css,
    /\.settings-page \{[^}]*overflow-x: hidden;/,
    '不许用 overflow-x: hidden 藏掉设置页的横向溢出',
  );
});

/* ------------------------------------------------------------ T780 search */

const searchBuild = await compileForNode(
  [path.join(src, 'lib/settingsSearch.ts')],
  'nini-settings-search-',
);
const search = await searchBuild.load('lib/settingsSearch.js');
const searchI18n = await searchBuild.load('lib/i18n.js');
test.after(() => searchBuild.cleanup());

test('T780 search: zh / en / pinyin initials all hit the same item', () => {
  searchI18n.setLang('zh');
  const idsOf = (query) => search.searchSettings(query).map((hit) => hit.id);
  // 中文标题（来自 i18n 的 title）命中「语言」。
  assert.ok(idsOf('语言').includes('appearance.language'), idsOf('语言').join(','));
  // 英文标题 / 别名命中同一项（即使当前界面是中文）。
  assert.ok(idsOf('language').includes('appearance.language'), idsOf('language').join(','));
  // 拼音首字母（yy = 语言，zt = 主题）。
  assert.ok(idsOf('yy').includes('appearance.language'), idsOf('yy').join(','));
  assert.ok(idsOf('zt').includes('appearance.theme'), idsOf('zt').join(','));
  // 另一项按英文关键词也能命中。
  assert.ok(idsOf('retention').includes('storage.retention'));
  assert.ok(idsOf('缓存').includes('storage.cache'));
  // 多 token 是 AND：pairing code 收窄到配对相关项。
  const narrow = idsOf('pairing code');
  assert.ok(narrow.includes('service.pairing'), narrow.join(','));
  assert.ok(
    narrow.every((id) => id.includes('pairing') || id.includes('remote')),
    `pairing code should not hit unrelated rows: ${narrow.join(',')}`,
  );
  // 空查询不渲染任何结果（不是「全部」）。
  assert.deepEqual(search.searchSettings('   '), []);
  assert.equal(search.hasSearchQuery('   '), false);

  // T1301: a non-super admin never gets hidden-section / restart entries back.
  const nonAdmin = { superAdmin: false };
  for (const query of ['导入', 'import', '身份', 'identity', '重启', 'restart']) {
    const hidden = search.searchSettings(query, nonAdmin).map((hit) => hit.id);
    assert.equal(hidden.includes('import.sessions'), false, `${query}: ${hidden.join(',')}`);
    assert.equal(hidden.includes('identity.files'), false, `${query}: ${hidden.join(',')}`);
    assert.equal(hidden.includes('service.restart'), false, `${query}: ${hidden.join(',')}`);
  }
  assert.ok(idsOf('导入').includes('import.sessions'));
  assert.ok(idsOf('身份').includes('identity.files'));
  assert.ok(idsOf('重启').includes('service.restart'));
});

test('T780 search: unknown query has no hit and the empty copy says so in both languages', () => {
  searchI18n.setLang('zh');
  assert.deepEqual(search.searchSettings('zzzz-no-such-setting'), []);
  assert.equal(search.firstSearchHit('zzzz-no-such-setting'), null);
  const zhEmpty = searchI18n.t('settings.search.empty');
  assert.match(zhEmpty, /没有匹配的设置/);
  searchI18n.setLang('en');
  const enEmpty = searchI18n.t('settings.search.empty');
  assert.doesNotMatch(enEmpty, /[\u4e00-\u9fff]/);
  assert.match(enEmpty, /No matching settings/i);
  searchI18n.setLang('zh');
  // 空查询：不显示任何「没有匹配」的提示（由页面用 hasSearchQuery 控制）。
  assert.equal(search.hasSearchQuery(''), false);
});

test('T780 search: index is derived from declared keys/targets, not a second copy', () => {
  const items = search.SETTINGS_SEARCH_ITEMS;
  assert.ok(items.length >= 12, `expected the settings rows, got ${items.length}`);
  const seen = new Set();
  for (const item of items) {
    assert.ok(!seen.has(item.id), `duplicate search id ${item.id}`);
    seen.add(item.id);
    assert.ok(
      sections.SETTINGS_SECTIONS.some((s) => s.key === item.section),
      `${item.id}: bad section`,
    );
    assert.ok(
      item.labelKey in searchI18n.MESSAGES,
      `${item.id}: labelKey missing ${item.labelKey}`,
    );
    if (item.hintKey) {
      assert.ok(item.hintKey in searchI18n.MESSAGES, `${item.id}: hintKey missing ${item.hintKey}`);
    }
    assert.ok(item.keywords.length >= 3, `${item.id}: needs keyword aliases (zh/en/pinyin)`);
    assert.ok(
      item.target.startsWith('[data-testid="'),
      `${item.id}: target must be a data-testid selector`,
    );
    // Every item that is rendered on the page carries its testid attribute; the
    // rows we added for search are checked here so a rename cannot leave a dead jump.
    const testId = /\[data-testid="([^"]+)"\]/.exec(item.target)?.[1] ?? '';
    if (
      item.id.startsWith('appearance.') ||
      item.id === 'connectors.mcp' ||
      item.id === 'import.sessions' ||
      item.id === 'identity.files'
    ) {
      assert.ok(page.includes(`data-testid="${testId}"`), `${item.id}: page has no ${testId}`);
    }
  }
  // Queries must never be hardcoded in the index: the display label comes from
  // the current language's i18n value (zh and en differ for 语言 / Language).
  searchI18n.setLang('zh');
  const zhHit = search.firstSearchHit('yy');
  searchI18n.setLang('en');
  const enHit = search.firstSearchHit('yy');
  assert.equal(zhHit.label, '语言');
  assert.equal(enHit.label, 'Language');
  searchI18n.setLang('zh');
});

test('T780 search: page wires input, Enter jump, highlight, and not-blank empty state', () => {
  assert.match(page, /data-testid="settings-search"/);
  assert.match(page, /searchSettings\(searchQuery, \{ superAdmin \}\)/);
  assert.match(page, /data-testid="settings-search-results"/);
  assert.match(page, /data-testid="settings-search-empty"/);
  assert.match(page, /t\('settings\.search\.empty'\)/);
  assert.match(page, /event\.key === 'Enter'/);
  assert.match(page, /data-testid={`settings-search-hit-\$\{hit\.id\}`}/);
  assert.match(page, /target\.classList\.add\('is-search-hit'\)/);
  assert.match(page, /target\.scrollIntoView\?\.\(/);
  // The highlight is an outline (no geometry change) and the input is narrow-safe.
  assert.match(css, /\.is-search-hit \{[\s\S]*?outline: 2px solid var\(--accent\);/);
  assert.match(css, /\.settings-search-input \{[\s\S]*?max-width: 100%;/);
});
