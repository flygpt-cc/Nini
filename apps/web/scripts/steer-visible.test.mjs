#!/usr/bin/env node
/**
 * A delivered prompt is on screen immediately — whatever the agent reports.
 *
 *   node apps/web/scripts/steer-visible.test.mjs
 *
 * 用户反馈（2026-12-10）：「插队 投递消息不上屏又出现了」。`delivered:"steer"`
 * 只有 core 会报；opencode 的 HTTP 适配器只回 `{message_id, session}`，于是客户端
 * 既不弹 chip 也不插行，要等回合的镜像才出现。响应既然已经给出 message_id，就
 * 先插行，等真正的 `message.created` 到达时再按 id 去重（幂等）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const store = readFileSync(path.resolve(here, '../src/store/useStore.ts'), 'utf8');

test('every accepted prompt names a row and inserts it right away', () => {
  const start = store.indexOf('const sendTo = async');
  assert.ok(start > 0, 'sendTo must exist');
  const body = store.slice(start, start + 5200);
  assert.match(
    body,
    /if \(result\.message_id\) insertOptimisticUser\(sessionId, result\.message_id, text\);/,
    'the normal path must not wait for message.created',
  );
});

test('the steer branch still tags the chip and inserts by id', () => {
  const start = store.indexOf('const sendTo = async');
  const body = store.slice(start, start + 5200);
  assert.match(body, /if \(result\.delivered === 'steer' && result\.message_id\) \{/);
  assert.match(body, /steer_state: 'pending'/);
  assert.match(body, /insertOptimisticUser\(sessionId, result\.message_id, text, \{/);
});

test('the insert is idempotent by message id', () => {
  const start = store.indexOf('const insertOptimisticUser = (');
  assert.ok(start > 0);
  const body = store.slice(start, start + 700);
  assert.match(body, /if \(state\.messageById\[messageId\]\) return;/);
});
