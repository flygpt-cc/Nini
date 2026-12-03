#!/usr/bin/env node
/**
 * Connect-error classification: the copy table has one entry per failure kind
 * (rotated token vs refused port vs expired pairing code), so the console must
 * pick the right one from the SDK error rather than printing `连接失败：<raw>`.
 *
 *   node apps/web/scripts/error-copy.test.mjs
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/errorCopy.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-errcopy-',
);
const { connectErrorCopy, promptBusyCopy } = await build.load('lib/errorCopy.js');
const { setLang, t } = await build.load('lib/i18n.js');

test.after(() => build.cleanup());

test('401 / unauthorized → 连接被拒绝 + the nini token instruction', () => {
  const copy = connectErrorCopy('missing or invalid token', 'unauthorized');
  assert.equal(copy.title, t('error.unauthorized.title'));
  assert.equal(copy.body, t('error.unauthorized.body'));
  // Older services report the bare HTTP status.
  assert.equal(connectErrorCopy('401 Unauthorized').title, t('error.unauthorized.title'));
});

test('an expired pairing code is not reported as a generic connect failure', () => {
  const copy = connectErrorCopy(
    '配对码无效或已过期（10 位 Crockford，有效期 300s）：请回 service 侧执行 `nini pair` 重新取码',
    'invalid_code',
  );
  assert.equal(copy.title, t('error.invalidCode.title'));
  assert.equal(connectErrorCopy('bad code', 'invalid_code').title, t('error.invalidCode.title'));
});

test('a stale reconnect token tells the user to pair again', () => {
  const copy = connectErrorCopy('anything', 'invalid_token');
  assert.equal(copy.title, t('error.invalidToken.title'));
  assert.equal(copy.body, t('error.invalidToken.body'));
});

test('relay offline is its own message (NINI_RELAY_URL hint), not "connection failed"', () => {
  assert.equal(
    connectErrorCopy('machine offline', 'machine_offline').title,
    t('error.relayOffline.title'),
  );
  assert.equal(connectErrorCopy('relay 路由到机器失败').title, t('error.relayOffline.title'));
});

test('anything else is a plain connection failure with the checklist body', () => {
  const copy = connectErrorCopy('Failed to fetch');
  assert.equal(copy.title, t('error.connect.title'));
  assert.equal(copy.body, t('error.connect.body'));
});

test('the body switches language with the console', () => {
  setLang('en');
  assert.equal(connectErrorCopy('', 'unauthorized').title, 'Connection refused');
  assert.equal(connectErrorCopy('', 'invalid_code').title, 'Invalid pairing code');
  setLang('zh');
  assert.equal(connectErrorCopy('', 'unauthorized').title, '连接被拒绝');
});

// ---------------------------------------------------------------------------
// 409 session_busy — the old client printed `发送失败：<session>（HTTP 409）`
// ---------------------------------------------------------------------------
test('a busy prompt is copy with the elapsed seconds, not a raw HTTP status', () => {
  const copy = promptBusyCopy(
    { code: 'session_busy', message: 'a turn is still running', running_ms: 12400 },
    'session_busy',
  );
  assert.equal(copy.title, t('error.sessionBusy.title'));
  assert.equal(copy.seconds, 12);
  assert.equal(copy.stale, false);
  assert.equal(copy.body, t('error.sessionBusy.body', { seconds: 12 }));
  assert.match(copy.body, /12/);
  assert.doesNotMatch(copy.body, /HTTP/);
});

test('a busy body without a live turn is flagged stale (force-idle + retry)', () => {
  assert.equal(promptBusyCopy({ code: 'session_busy' }, 'session_busy').stale, true);
  assert.equal(promptBusyCopy({ code: 'session_busy', running_ms: 0 }, 'session_busy').stale, true);
  assert.equal(
    promptBusyCopy({ code: 'session_busy', running_ms: 250 }, 'session_busy').stale,
    false,
  );
});

test('any other failure is not classified as busy', () => {
  assert.equal(promptBusyCopy({ code: 'agent_error' }, 'agent_error'), null);
  assert.equal(promptBusyCopy(undefined, undefined), null);
  assert.equal(promptBusyCopy('HTTP 500', 'http_500'), null);
});

test('the busy copy switches language too', () => {
  setLang('en');
  const copy = promptBusyCopy({ code: 'session_busy', running_ms: 3000 });
  assert.equal(copy.title, 'A turn is still running');
  assert.match(copy.body, /3s/);
  assert.match(copy.body, /abort/i);
  setLang('zh');
  assert.equal(promptBusyCopy({ code: 'session_busy' }).title, '上一回合仍在运行');
});
