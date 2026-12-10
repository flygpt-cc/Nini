#!/usr/bin/env node
/**
 * Clicking a favorite jumps to the turn it came from.
 *
 *   node apps/web/scripts/favorites-jump.test.mjs
 *
 * 用户要求（2026-12-10）：「收藏列表中点击可以快速定位到会话中」。收藏可以比
 * 首屏更早（100 条之外），所以不是简单 scrollIntoView：要先打开会话、必要时
 * 往回翻页，找到消息后再把 `reveal` 交给 ChatView 滚动 + 高亮。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const store = readFileSync(path.resolve(here, '../src/store/useStore.ts'), 'utf8');
const window = readFileSync(path.resolve(here, '../src/components/FavoritesWindow.tsx'), 'utf8');
const chat = readFileSync(path.resolve(here, '../src/components/ChatView.tsx'), 'utf8');

test('the store reveals a favorite by opening its session and paging back', () => {
  const start = store.indexOf('revealMessage: async');
  assert.ok(start > 0, 'revealMessage must exist');
  const body = store.slice(start, start + 1800);
  assert.match(body, /favoritesOpen: false/, 'the window closes on jump');
  assert.match(body, /selectSession\(sessionId\)/, 'a different session is opened');
  assert.match(body, /loadOlder\(sessionId, \{ force: true \}\)/, 'older pages are read');
  assert.match(body, /hasMore/, 'paging is bounded by hasMore');
  assert.match(body, /nonce: nonce \+ 1/, 'the target is re-armed after the row loads');
});

test('a favorite row is the click target and the actions opt out', () => {
  assert.match(window, /revealMessage\(item\.sessionId, item\.id\)/);
  assert.match(window, /role="button"/);
  assert.match(window, /event\.stopPropagation\(\);\n\s+download\(item\)/);
  assert.match(window, /event\.stopPropagation\(\);\n\s+remove\(item\.id\)/);
});

test('ChatView scrolls to and flashes the revealed row', () => {
  assert.match(chat, /state\.reveal/);
  assert.match(chat, /querySelector<HTMLElement>\(`\[data-message-id=/);
  assert.match(chat, /scrollIntoView\(\{ block: 'center', behavior: 'smooth' \}\)/);
  assert.match(chat, /classList\.add\('is-revealed'\)/);
  assert.match(chat, /revealNonce/, 'one scroll per click, not on every message');
});
