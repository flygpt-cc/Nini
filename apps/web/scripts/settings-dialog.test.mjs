#!/usr/bin/env node
/**
 * Settings is one **page**, and its left rail has exactly three shortcuts.
 *
 *   node apps/web/scripts/settings-dialog.test.mjs
 *
 * T658 (2026-12-11)：两端统一「设置 = 整页」。顶栏的 ⚙ 从「打开弹窗」改成
 * 「进入 /settings」：深链直达、浏览器后退正确、没有遮罩。左栏只留 配对 /
 * 语言 / 主题 三个快捷项；外观 / 连接器 / 导入 / 身份 / 服务整体搬到内容区。
 *
 * 文件名保留（`settings-dialog.test.mjs`）是为了沿用 npm test 的旧清单；断言的
 * 是新结构。真实的 DOM 断言在 `scripts/e2e-settings-page.mjs`。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const layout = readFileSync(path.resolve(here, '../src/components/AppLayout.tsx'), 'utf8');
const page = readFileSync(path.resolve(here, '../src/components/SettingsPage.tsx'), 'utf8');
const app = readFileSync(path.resolve(here, '../src/App.tsx'), 'utf8');
const i18n = readFileSync(path.resolve(here, '../src/lib/i18n.ts'), 'utf8');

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

test('the left rail holds exactly three shortcuts', () => {
  const start = page.indexOf('data-testid="settings-rail"');
  const end = page.indexOf('</nav>', start);
  assert.ok(start > 0 && end > start, 'left rail not found');
  const rail = page.slice(start, end);
  const quick = rail.match(/data-testid="settings-quick-/g) ?? [];
  assert.equal(quick.length, 3, `expected 配对/语言/主题, found ${quick.length}`);
  for (const id of ['pairing', 'language', 'theme']) {
    assert.match(rail, new RegExp(`data-testid="settings-quick-${id}"`));
  }
  // The five sections are content-column navigation, never rail entries.
  assert.doesNotMatch(rail, /settings-tab-/);
  assert.doesNotMatch(rail, /settings\.tab\./);
});

test('pairing opens the existing machine flow; language + theme switch in place', () => {
  assert.match(page, /SettingsPage\(\{ onOpenPairing \}/);
  assert.match(page, /data-testid="settings-quick-pairing"[\s\S]{0,300}onClick=\{\(\) => onOpenPairing\?\.\(\)\}/);
  assert.match(page, /<LangToggle \/>/, 'language reuses the existing control');
  assert.match(page, /<ThemeToggle \/>/, 'theme reuses the existing control');
  // AppLayout still owns the pairing/machine flow (no second implementation).
  assert.match(layout, /onOpenPairing=\{\(\) => openPairingForm\(\)\}/);
});

test('the five content sections and T655 retention moved over intact', () => {
  assert.match(
    page,
    /type Section = 'appearance' \| 'connectors' \| 'import' \| 'identity' \| 'service'/,
  );
  for (const section of ['connectors', 'import', 'identity', 'service']) {
    assert.match(page, new RegExp(`section === '${section}'`), `${section} stays reachable`);
  }
  // T655 must keep working on the page (same testids as the dialog had).
  assert.match(page, /data-testid="settings-retention-row"/);
  assert.match(page, /data-testid="retention-months"/);
  assert.match(page, /data-testid="retention-permanent"/);
  assert.match(page, /setLocalRetention\(/);
});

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
});
