#!/usr/bin/env node
/**
 * History is lazy: opening a conversation must not fetch the pages above it.
 *
 *   node apps/web/scripts/history-lazy.test.mjs
 *
 * 用户要求（2026-12-09）：「不自动载入更早信息，滚动加载」。首屏只读一页
 * （snapshot 100 条），更早的回合由「滚到顶部」触发 `loadOlder`；打开会话、
 * 切回前台都不许在后台连拉 8 页（那正是用户要去掉的行为）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const store = readFileSync(path.resolve(here, '../src/store/useStore.ts'), 'utf8');
const chat = readFileSync(path.resolve(here, '../src/components/ChatView.tsx'), 'utf8');

test('the store has no background history backfill', () => {
  assert.doesNotMatch(store, /backfillHistory/, 'no helper may prefetch older pages');
  assert.doesNotMatch(store, /HISTORY_BACKFILL_PAGES/, 'the 8-page budget must be gone');
});

test('opening a conversation only reads its first page', () => {
  const ensureStart = store.indexOf('    ensureHistory: async');
  const selectStart = store.indexOf('    selectSession: async');
  assert.ok(ensureStart > 0 && selectStart > ensureStart, 'both actions must exist');

  const ensureBody = store.slice(ensureStart, selectStart);
  assert.doesNotMatch(ensureBody, /loadOlder/, 'ensureHistory must not page older history');

  const projectsAt = store.indexOf(
    '    /* ---------------------------------------------------------- projects */',
    selectStart,
  );
  const selectBody = store.slice(selectStart, projectsAt > 0 ? projectsAt : selectStart + 6000);
  assert.doesNotMatch(selectBody, /loadOlder/, 'selectSession must not page older history');
});

test('returning to the foreground does not page older history', () => {
  const start = store.indexOf('Returning to the foreground');
  assert.ok(start > 0, 'the visibility handler must be documented');
  const body = store.slice(start, start + 900);
  assert.doesNotMatch(body, /loadOlder/, 'foreground only finishes the first page');
});

test('scrolling near the top is what asks for older pages', () => {
  assert.match(chat, /const LOAD_OLDER_AT = \d+/, 'a near-top threshold must exist');
  assert.match(
    chat,
    /scrollTop < LOAD_OLDER_AT\) void requestOlder\(\)/,
    'the scroll handler must trigger requestOlder',
  );

  const start = chat.indexOf('const requestOlder = useCallback');
  assert.ok(start > 0, 'requestOlder must exist');
  const body = chat.slice(start, start + 900);
  assert.match(body, /loadOlder\(id\)/, 'requestOlder must call loadOlder');
  assert.match(
    body,
    /anchorRef\.current = visibleAnchor\(element\)/,
    'the visible position must be anchored while older rows are prepended',
  );
});
