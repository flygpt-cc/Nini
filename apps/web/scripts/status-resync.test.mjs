#!/usr/bin/env node
/**
 * A reconnect must not leave the header on 空闲.
 *
 *   node apps/web/scripts/status-resync.test.mjs
 *
 * 用户反馈（2026-12-10）：「桌面对话状态又不正常了，显示空闲」。服务端该会话是
 * `running`，浏览器重新加载也对；差别在事件流：daemon 重启 / 后台暂停 / 环形
 * 缓冲断裂会丢掉 `turn.started`，客户端只靠事件就永远停在 idle。钉住两条兜底：
 *   1. 重连（第 2 次 hello）重新读当前会话 + 会话列表；
 *   2. 刷新快照时 `status` 以服务端为准（本地行更新只保留标题/置顶等字段）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const store = readFileSync(path.resolve(here, '../src/store/useStore.ts'), 'utf8');

test('a reconnect re-reads the open session and the list', () => {
  const start = store.indexOf('onHello: () => {');
  assert.ok(start > 0, 'onHello must exist');
  const body = store.slice(start, start + 700);
  assert.match(body, /hellos > 1/, 'only a reconnect, not the first handshake');
  assert.match(body, /refreshActiveTail\(\)/, 'the open session must be re-read');
  assert.match(body, /refreshSessions\(\{ cache: false, silent: true \}\)/, 'the list too');
});

test('a fresh snapshot wins on status even when the local row is newer', () => {
  const start = store.indexOf('const refreshActiveTail = async');
  assert.ok(start > 0, 'refreshActiveTail must exist');
  const body = store.slice(start, start + 1800);
  assert.match(
    body,
    /local\.updated_at > snapshot\.session\.updated_at/,
    'the local row still wins on the other columns',
  );
  assert.match(
    body,
    /\{ \.\.\.local, status: snapshot\.session\.status \}/,
    'status comes from the snapshot',
  );
});
