#!/usr/bin/env node
/**
 * 「文件 / 终端」入口的位置（no browser).
 *
 *   node apps/web/scripts/panel-tabs.test.mjs
 *
 * User report (2026-12-03): the two buttons sat in the *global* top bar —
 * crowded, and not global navigation. What must hold:
 *
 *   1. the tabs are session-scoped: no session → no tabs
 *      (`panelTabs(false) === []`);
 *   2. with a session the console offers exactly 文件 then 终端, labelled
 *      through the same i18n keys as the panel itself;
 *   3. every entry point shares one toggle rule (`togglePanel`): clicking the
 *      open tab closes the panel, another tab switches to it;
 *   4. `ChatView` renders the tabs from that list and calls the `onPanel`
 *      handler `AppLayout` owns (the same one `/files` / `/terminal` reach);
 *   5. the top bar / ⋯ menu no longer carry the two buttons.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');
const libDir = path.join(SRC, 'lib');

const build = await compileForNode([path.join(libDir, 'panelTabs.ts')], 'nini-panel-tabs-');
const tabs = await build.load('lib/panelTabs.js');
const { MESSAGES } = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

test.after(() => build.cleanup());

test('no session → no file/terminal tabs', () => {
  assert.deepEqual(tabs.panelTabs(false), []);
});

test('a session offers 文件 then 终端, through the panel copy keys', () => {
  assert.deepEqual(tabs.panelTabs(true), [
    { kind: 'files', labelKey: 'files.title' },
    { kind: 'terminal', labelKey: 'terminal.title' },
  ]);
  assert.equal(MESSAGES['files.title'].zh, '文件');
  assert.equal(MESSAGES['terminal.title'].zh, '终端');
  assert.equal(MESSAGES['files.title'].en, 'Files');
  assert.equal(MESSAGES['terminal.title'].en, 'Terminal');
});

test('one toggle rule: same tab closes, another switches', () => {
  assert.equal(tabs.togglePanel(null, 'files'), 'files');
  assert.equal(tabs.togglePanel(null, 'terminal'), 'terminal');
  assert.equal(tabs.togglePanel('files', 'files'), null, 'clicking the open tab closes it');
  assert.equal(tabs.togglePanel('terminal', 'terminal'), null);
  assert.equal(tabs.togglePanel('files', 'terminal'), 'terminal', 'the other tab switches');
  assert.equal(tabs.togglePanel('terminal', 'files'), 'files');
});

test('ChatView renders the tabs and calls the shared onPanel handler', () => {
  const chat = read('components/ChatView.tsx');
  // The list comes from the pure helper, driven by "is there a session".
  assert.match(chat, /const tabs = panelTabs\(Boolean\(session\)\)/);
  assert.match(chat, /tabs\.map\(\(tab\) =>/);
  assert.match(chat, /onClick=\{\(\) => onPanel\(tab\.kind\)\}/);
  assert.match(chat, /aria-pressed=\{panel === tab\.kind\}/);
  // The empty state returns before the header → no tabs without a session.
  // T661：会话头部多了一个窄屏返回节点，`className` 变成 `clsx('chat-head', …)`。
  const emptyReturn = chat.indexOf('if (!session) {');
  const header = chat.indexOf("<header className={clsx('chat-head'");
  assert.ok(emptyReturn > 0 && header > emptyReturn, 'the header is inside the session branch');
});

test('AppLayout owns the panel state and passes the same handler down', () => {
  const layout = read('components/AppLayout.tsx');
  // T661：ChatView 多一个 `onBack`（窄屏详情页的 `‹ 会话`，宽屏 undefined）。
  assert.match(layout, /<ChatView\s+panel=\{panel\}\s+onPanel=\{openPanel\}/);
  assert.match(layout, /setPanel\(\(current\) => togglePanel\(current, next\)\)/);
  // The window event behind /files and /terminal lands on the same state.
  assert.match(layout, /window\.addEventListener\('nini:open-panel', onPanel\)/);
});

test('the top bar and ⋯ menu no longer carry 文件/终端', () => {
  const layout = read('components/AppLayout.tsx');
  assert.doesNotMatch(layout, /topbar-panel-btns/);
  assert.doesNotMatch(layout, /topbar-panel-toggle/);
  assert.doesNotMatch(layout, /panel-btn/);

  // The bar itself never mentions the two panels …
  const barStart = layout.indexOf('<header className="topbar">');
  const barEnd = layout.indexOf('</header>', barStart);
  const bar = layout.slice(barStart, barEnd);
  assert.ok(barStart > 0 && barEnd > barStart, 'the top bar is still there');
  assert.doesNotMatch(bar, /files\.title|terminal\.title|chat-panel-tab/);

  // … and the only remaining literal occurrence is the right panel's own tab
  // strip (`right-tabs`), which is inside the panel, not navigation.
  assert.equal(layout.match(/t\('files\.title'\)/g)?.length, 1);
  assert.equal(layout.match(/t\('terminal\.title'\)/g)?.length, 1);
});
