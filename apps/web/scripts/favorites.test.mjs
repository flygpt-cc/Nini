#!/usr/bin/env node
/**
 * Saved turns + Markdown download — source-level pins (no browser).
 *
 *   node apps/web/scripts/favorites.test.mjs
 *
 * 用户要求（2026-12-09）：「增加每个回合会话文本结果的收藏和 md 文档下载功能，
 * 先在桌面端实现」。
 *
 * 钉住的是：
 *   1. 每个有文本的回合都有 ☆/★（收藏）与 ⤓（下载 md）两个动作；
 *   2. 下载内容是**原文 + 角色/时间/模型**头的 Markdown，文件名经过清理；
 *   3. 收藏按消息 id 去重、可取消、有上限；
 *   4. 顶栏能打开收藏窗口，窗口里可以再下载或删除。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(here, rel), 'utf8');

const chat = read('../src/components/ChatView.tsx');
const exporter = read('../src/lib/messageExport.ts');
const favorites = read('../src/lib/favorites.ts');
const window = read('../src/components/FavoritesWindow.tsx');
const layout = read('../src/components/AppLayout.tsx');

test('every turn with text carries a save and a download action', () => {
  assert.match(chat, /data-testid="msg-favorite"/, 'save toggle');
  assert.match(chat, /data-testid="msg-download"/, 'download action');
  assert.match(chat, /favorites\.star/, 'the star has a label/tooltip');
  assert.match(chat, /downloadTurn\(/, 'download builds the document');
  assert.doesNotMatch(
    chat,
    /<MessageTurnActions[\s\S]{0,80}toolOnly/,
    'tool-only turns have no actions (guarded by copyText)',
  );
});

test('the Markdown keeps the text verbatim and adds the turn header', () => {
  assert.match(exporter, /export function turnMarkdown/);
  assert.match(exporter, /角色：/, 'role line');
  assert.match(exporter, /时间：/, 'timestamp line');
  assert.match(exporter, /模型：/, 'model line when present');
  assert.match(exporter, /doc\.text\.trim\(\)/, 'body is the original text');
  // The sanitiser strips filesystem-hostile characters by code point (a regex
  // with a control-character range trips `no-control-regex`).
  assert.match(exporter, /'\\\\\/:\*\?"<>\|'\.includes\(char\)/, 'file name is sanitised');
  assert.match(exporter, /text\/markdown/, 'served as markdown');
});

test('favorites are unique, removable and bounded', () => {
  assert.match(favorites, /export function toggleFavorite/);
  assert.match(
    favorites,
    /items\.filter\(\(item\) => item\.id !== turn\.id\)/,
    'a second toggle removes',
  );
  assert.match(favorites, /FAVORITES_LIMIT = 200/, 'bounded list');
  assert.match(favorites, /nini\.web\.favorites/, 'persisted locally');
});

test('the saved-turns window is reachable and exports each row', () => {
  assert.match(layout, /<FavoritesWindow \/>/, 'mounted');
  assert.match(layout, /data-testid="favorites-open"/, 'topbar entry');
  assert.match(window, /data-testid="favorite-download"/, 'per-row download');
  assert.match(window, /data-testid="favorite-remove"/, 'per-row delete');
  assert.match(window, /downloadTurn\(/, 'reuses the same exporter');
});
