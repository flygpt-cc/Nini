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
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-settings-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// `src/format/time.ts` imports `../i18n`, so compile both exactly like the app
// does (same seam as `scripts/lang.test.mjs`) instead of re-implementing it.
execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/i18n.ts'),
    path.join(appRoot, 'src/format/time.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);
const { formatElapsed } = await import(
  pathToFileURL(path.join(outDir, 'format', 'time.js')).href
);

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

// ---------------------------------------------------- import "last run" copy
// P3 (QA 2026-12-10): the panel printed the raw ISO microsecond string
// `2026-12-04T14:25:23.993499+00:00`; it must read as 刚刚 / N 分钟前 / …
test('last import renders as elapsed time, through copy keys', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const iso = (offsetSeconds) => new Date(now - offsetSeconds * 1000).toISOString();

  setLang('zh');
  assert.equal(formatElapsed(iso(10), now), '刚刚');
  assert.equal(formatElapsed(iso(59), now), '刚刚');
  assert.equal(formatElapsed(iso(60), now), '1 分钟前');
  assert.equal(formatElapsed(iso(45 * 60), now), '45 分钟前');
  assert.equal(formatElapsed(iso(3600), now), '1 小时前');
  // 14:25 UTC is 22:25 in Asia/Shanghai on the same day: still "hours ago",
  // never the bare clock (that was the whole bug).
  assert.equal(formatElapsed(iso(6 * 3600), now), '6 小时前');
  assert.equal(formatElapsed(iso(23.9 * 3600), now), '23 小时前');
  assert.equal(formatElapsed(iso(3 * 86400), now), '3 天前');
  assert.equal(formatElapsed(iso(7 * 86400), now), '7 天前');

  setLang('en');
  assert.equal(formatElapsed(iso(30), now), 'just now');
  assert.equal(formatElapsed(iso(5 * 60), now), '5 min ago');
  assert.equal(formatElapsed(iso(3 * 3600), now), '3 h ago');
  assert.equal(formatElapsed(iso(2 * 86400), now), '2 d ago');
  setLang(null);

  // Older than a week: a local date, no "天前" and no raw ISO string.
  setLang('zh');
  const old = formatElapsed('2026-11-04T14:25:23.993499+00:00', now);
  assert.doesNotMatch(old, /T14:25|\+00:00|:\d\d\.\d+/);
  assert.match(old, /2026/);
  setLang(null);

  // A missing / unparseable value degrades to "—" and never throws.
  for (const bad of [null, undefined, '', 'not-a-date', '2026-13-45T99:99:99Z']) {
    assert.equal(formatElapsed(bad, now), '—', `expected — for ${String(bad)}`);
  }

  // The screen uses the copy key + the formatter, not `?? '—'` on the raw field.
  assert.match(settings, /formatElapsed\(/);
  assert.match(settings, /settings\.import\.last/);
  assert.doesNotMatch(settings, /status\?\.last_run_at \?\?/);
});

// ------------------------------------------------- confirm dialogs have copy
test('restart / disconnect confirmations explain the consequences', () => {
  // Both Alert.alert calls now pass a body: the 2nd argument must not be ''.
  const alerts = settings.match(/Alert\.alert\(/g) ?? [];
  assert.equal(alerts.length, 2, 'expected the restart + disconnect dialogs');
  assert.doesNotMatch(settings, /Alert\.alert\(\s*t\([^)]*\),\s*''/);
  assert.doesNotMatch(settings, /Alert\.alert\([^,]+,\s*''/);
  assert.match(settings, /settings\.service\.restartMessage/);
  assert.match(settings, /settings\.service\.disconnectMessage/);

  setLang('zh');
  assert.match(t('settings.service.restartMessage'), /中断/);
  assert.match(t('settings.service.disconnectMessage'), /断开/);
  setLang('en');
  assert.match(t('settings.service.restartMessage'), /interrupted/);
  assert.match(t('settings.service.disconnectMessage'), /disconnected/);
  setLang(null);
});

// --------------------------------------------- settings stays reachable-only
test('no unreachable "not connected" branch is left in Settings', () => {
  // Reachability: the only entry is `ConnectionBar`, rendered only when the
  // screen is not `connect`; `config === null` is forced back to the connect
  // screen. So `!api` inside the body is dead UI and must not come back
  // without an entry that makes it reachable (QA 2026-12-10, P3).
  assert.match(app, /const connected = screen\.name !== 'connect'/);
  assert.match(app, /connected \? \(\s*<ConnectionBar/);
  assert.match(app, /if \(config === null && !switchingRef\.current\) setScreen\(\{ name: 'connect' \}\)/);
  assert.doesNotMatch(settings, /\{!api \?/);
  assert.doesNotMatch(settings, /<Text style=\{styles\.muted\}>\{t\('settings\.notConnected'\)\}/);
  // The guard itself stays: a request with no transport becomes a notice.
  assert.match(settings, /if \(!api\) throw new Error\(t\('settings\.notConnected'\)\)/);
});

// ------------------------------------- every section visible without scrolling
test('the section strip wraps instead of hiding Service off-screen', () => {
  // English labels need 456pt in one row; a horizontal ScrollView silently
  // clipped `Service` on a 390pt phone (QA 2026-12-10, P3).
  assert.doesNotMatch(settings, /^\s*horizontal$/m);
  assert.match(settings, /flexWrap: 'wrap'/);
  assert.match(settings, /testID="settings-tabs"/);
  // The strip keeps `flexGrow: 0` so it cannot eat the body's height again (P1).
  assert.match(settings, /tabsBar: \{ flexGrow: 0, flexShrink: 0/);
  assert.doesNotMatch(settings, /tabsBar: \{[^}]*height: 42/);
});
