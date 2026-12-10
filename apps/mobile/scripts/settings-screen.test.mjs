#!/usr/bin/env node
/**
 * Phone Settings mirrors the web/desktop dialog — same sections, same routes.
 *
 *   node scripts/settings-screen.test.mjs
 *
 * 用户要求（2026-12-10）：「多端设置功能要统一，现在APP都没有这些功能」。手机端
 * 必须能在同一处改外观、MCP 连接器、opencode 导入、身份文件和服务，而不是只有
 * 主题/语言；入口在会话页（手机）与侧栏（iPad）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const settings = readFileSync(path.resolve(here, '../src/screens/SettingsScreen.tsx'), 'utf8');
const app = readFileSync(path.resolve(here, '../App.tsx'), 'utf8');
const sidebar = readFileSync(path.resolve(here, '../src/components/SessionsSidebar.tsx'), 'utf8');
const phone = readFileSync(path.resolve(here, '../src/screens/SessionsScreen.tsx'), 'utf8');
const chat = readFileSync(path.resolve(here, '../src/screens/ChatScreen.tsx'), 'utf8');
const bar = readFileSync(path.resolve(here, '../src/components/ConnectionBar.tsx'), 'utf8');

test('the five sections match the web dialog', () => {
  for (const tab of ["'appearance'", "'connectors'", "'import'", "'identity'", "'service'"]) {
    assert.ok(settings.includes(tab), `missing tab ${tab}`);
  }
  for (const route of [
    '/api/mcp/servers',
    '/api/mcp/config',
    '/api/import/opencode',
    '/api/identity',
    '/api/service/restart',
  ]) {
    assert.ok(settings.includes(route), `missing route ${route}`);
  }
});

test('appearance uses the same theme + language choices', () => {
  assert.match(settings, /setPref\(/);
  assert.match(settings, /setLangChoice\(/);
  assert.match(settings, /'system', 'zh', 'en'/);
});

test('one settings entry, in the top navigation bar', () => {
  assert.match(app, /name: 'settings'/);
  assert.match(app, /setScreen\(settingsReturn\)/);
  // 设置只出现在顶部导航（ConnectionBar），不放进页面的主功能区。
  assert.match(bar, /onPressSettings/);
  assert.match(bar, /testID="topbar-settings"/);
  assert.match(app, /onPressSettings=\{openSettings\}/);
  assert.doesNotMatch(chat, /onOpenSettings/);
  assert.doesNotMatch(phone, /onOpenSettings/);
  assert.doesNotMatch(sidebar, /onOpenSettings/);
});
