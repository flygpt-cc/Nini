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

test('one settings entry on the phone and in the iPad sidebar', () => {
  assert.match(app, /name: 'settings'/);
  assert.match(app, /onOpenSettings=\{openSettings\}/);
  assert.match(phone, /onOpenSettings/);
  assert.match(phone, /testID="sessions-settings"/);
  assert.match(app, /setScreen\(settingsReturn\)/);
  assert.match(sidebar, /onOpenSettings/);
  // 设置入口在会话顶栏最右侧（Web/桌面同一约定）。
  assert.match(chat, /onOpenSettings/);
  assert.match(chat, /testID="chat-settings"/);
});
