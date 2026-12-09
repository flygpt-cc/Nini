#!/usr/bin/env node
/**
 * Session-list paging state — no browser.
 *
 *   node apps/web/scripts/session-page.test.mjs
 *
 * 用户要求（原话）：「opencode agent模式下的会话不全，没有拿到所有的会话，这不科学，
 * 应该是能够拿到所有的会话（不包括子会话和空会话），分页了拉取」。
 *
 * `?agent=` 的并集没有跨 agent 游标，服务端一次返回全部匹配行（162 行，
 * `has_more=false`）。客户端「满一页就当作还有下一页」的启发式必须在**返回行数
 * 超过请求条数**时失效，否则列表底部挂一个永远点不完的「加载更多」，还会反复
 * 重读同一份列表。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const store = readFileSync(path.resolve(here, '../src/store/useStore.ts'), 'utf8');

test('sessionPageState trusts an oversized answer as the whole list', () => {
  const start = store.indexOf('function sessionPageState(');
  assert.ok(start > 0, 'sessionPageState must exist');
  const body = store.slice(start, start + 900);
  assert.match(body, /oversized/, 'must detect "server answered more than asked"');
  assert.match(body, /page\.length > limit/, 'oversized = answered rows > limit');
  assert.match(
    body,
    /hasMore: !oversized &&/,
    'an oversized answer must never advertise another page',
  );
});
