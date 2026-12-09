#!/usr/bin/env node
/**
 * Settings live in one dialog, not scattered across the top bar.
 *
 *   node apps/web/scripts/settings-dialog.test.mjs
 *
 * 用户要求（2026-12-09）：「右上角连接器换成设置，所有应用设置收到设置里」。顶栏
 * 只保留「设置」入口；主题、语言以及原有的 MCP / 导入 / 身份 / 服务都在这一个
 * 对话框里，手机宽度才不会挤成两行。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const layout = readFileSync(path.resolve(here, '../src/components/AppLayout.tsx'), 'utf8');
const dialog = readFileSync(path.resolve(here, '../src/components/SettingsDialog.tsx'), 'utf8');
const i18n = readFileSync(path.resolve(here, '../src/lib/i18n.ts'), 'utf8');

test('the top bar opens Settings instead of Connectors', () => {
  assert.match(layout, /import \{ SettingsDialog \} from '\.\/SettingsDialog'/);
  assert.doesNotMatch(layout, /ConnectorsDialog/, 'the old dialog must be gone');
  assert.match(layout, /data-testid="settings-open"/, 'one settings entry');
  assert.doesNotMatch(layout, /connectors-open/, 'the connectors button is replaced');
  assert.match(layout, /t\('settings\.short'\)/, 'the label is 设置');
});

test('appearance controls are no longer in the top bar', () => {
  assert.doesNotMatch(layout, /topbar-action-theme/, 'theme left the bar');
  assert.doesNotMatch(layout, /topbar-action-lang/, 'language left the bar');
  assert.doesNotMatch(layout, /<ThemeToggle \/>/, 'no theme control in the shell');
  assert.doesNotMatch(layout, /<LangToggle \/>/, 'no language control in the shell');
});

test('the settings dialog holds every app-level panel', () => {
  assert.match(dialog, /type Tab = 'appearance' \| 'mcp' \| 'import' \| 'identity' \| 'service'/);
  assert.match(dialog, /useState<Tab>\('appearance'\)/, 'appearance is the default tab');
  assert.match(dialog, /settings-tab-appearance/);
  assert.match(dialog, /<ThemeToggle \/>/, 'theme lives in appearance');
  assert.match(dialog, /<LangToggle \/>/, 'language lives in appearance');
  for (const tab of ['mcp', 'import', 'identity', 'service']) {
    assert.match(dialog, new RegExp(`tab === '${tab}'`), `${tab} stays reachable`);
  }
});

test('both languages define the settings copy', () => {
  assert.match(i18n, /'settings\.short': \{\s*zh: '设置',\s*en: 'Settings',/);
  assert.match(i18n, /'settings\.tab\.appearance': \{\s*zh: '外观',\s*en: 'Appearance',/);
});
