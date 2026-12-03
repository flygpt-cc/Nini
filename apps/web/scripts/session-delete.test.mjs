#!/usr/bin/env node
/**
 * Session-delete copy + outcome classification (no browser, no bundler).
 *
 *   node apps/web/scripts/session-delete.test.mjs
 *
 * `src/lib/sessionDelete.ts` only imports `i18n.ts` (both dependency-free), so
 * node's type stripping loads it directly. Pinned:
 *
 *   1. an idle session's dialog copy names the session and promises permanent
 *      loss, with no running-turn warning;
 *   2. a `running` session adds the abort-then-clear-queue warning;
 *   3. the English copy is complete (the dialog has no hard-coded strings);
 *   4. `404` is classified as "already gone" (treated as success), while 409 /
 *      500 / network errors are not.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/sessionDelete.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-session-delete-',
);
const { isSessionGoneError, sessionDeleteCopy } = await build.load('lib/sessionDelete.js');
const { setLang } = await build.load('lib/i18n.js');

test.after(() => build.cleanup());

test('idle session: titled copy, permanent-loss body, no running warning', () => {
  setLang('zh');
  const copy = sessionDeleteCopy({ title: '重构支付模块', status: 'idle' });
  assert.equal(copy.title, '删除会话「重构支付模块」？');
  assert.equal(
    copy.body,
    '将从本机数据库永久删除该会话的消息、工具记录、审批与事件，无法恢复。',
  );
  assert.equal(copy.running, null);
});

test('running session adds the abort + clear-queue warning', () => {
  setLang('zh');
  const copy = sessionDeleteCopy({ title: '长跑任务', status: 'running' });
  assert.equal(copy.running, '该会话正在运行，删除会先中止当前回合并清空队列。');
  // The warning mentions both consequences the user must accept.
  assert.match(copy.running, /中止当前回合/);
  assert.match(copy.running, /清空队列/);
});

test('English copy is complete (no key falls back to Chinese)', () => {
  setLang('en');
  const copy = sessionDeleteCopy({ title: 'Refactor payments', status: 'running' });
  assert.equal(copy.title, 'Delete the session “Refactor payments”?');
  assert.match(copy.body, /permanently deletes/);
  assert.match(copy.body, /cannot be undone/);
  assert.match(copy.running, /aborts the current turn/);
  assert.match(copy.running, /clears the queue/);
  setLang('zh');
});

test('a 404 counts as deleted; anything else is a real failure', () => {
  assert.equal(isSessionGoneError({ status: 404 }), true);
  assert.equal(isSessionGoneError(Object.assign(new Error('gone'), { status: 404 })), true);

  assert.equal(isSessionGoneError({ status: 409 }), false);
  assert.equal(isSessionGoneError({ status: 500 }), false);
  assert.equal(isSessionGoneError(new Error('network down')), false);
  assert.equal(isSessionGoneError(undefined), false);
  assert.equal(isSessionGoneError('404'), false);
});
