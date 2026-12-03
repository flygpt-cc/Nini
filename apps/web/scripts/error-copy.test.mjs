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
const { connectErrorCopy, promptBusyCopy, imageUnsupportedCopy } =
  await build.load('lib/errorCopy.js');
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

// ---------------------------------------------------------------------------
// A text-only model refusing an image: actionable copy, never the provider 400
// ---------------------------------------------------------------------------
const DEEPSEEK_400 =
  '400 invalid_parameter_error: The current model only supports text modality and does not support image input. Please remove the image content and retry.';
const GATEWAY_400 = 'Unsupported Image';
const JSON_400 = JSON.stringify(
  {
    error: {
      message: 'bad request',
      detail:
        '{"code":"invalid_parameter_error","message":"the model Does Not Support Image content"}',
    },
  },
  null,
  2,
);

test('a text-modality refusal matches from message / detail / body', () => {
  assert.ok(imageUnsupportedCopy({ code: 'http_400', message: DEEPSEEK_400 }));
  assert.ok(imageUnsupportedCopy({ message: 'request failed', detail: DEEPSEEK_400 }));
  assert.ok(imageUnsupportedCopy({ message: 'request failed', body: DEEPSEEK_400 }));
  assert.ok(imageUnsupportedCopy({ body: { error: { message: DEEPSEEK_400 } } }));
});

test('the gateway wording and case variants match too', () => {
  assert.ok(imageUnsupportedCopy({ code: 'http_400', message: GATEWAY_400 }));
  assert.ok(imageUnsupportedCopy({ message: 'UNSUPPORTED IMAGE (model=gpt-4o-mini)' }));
  assert.ok(imageUnsupportedCopy({ message: 'Only Supports Text Modality' }));
  assert.ok(imageUnsupportedCopy({ message: 'this endpoint cannot take IMAGE INPUT' }));
});

test('a phrase buried in a long JSON body is still recognised', () => {
  const copy = imageUnsupportedCopy({
    code: 'http_400',
    message: 'request failed',
    body: JSON_400,
  });
  assert.ok(copy);
  assert.doesNotMatch(copy.body, /invalid_parameter_error|invalid_parameter/);
});

test('a plain 400 that has nothing to do with images is not misclassified', () => {
  assert.equal(
    imageUnsupportedCopy({ code: 'http_400', message: 'bad request: unknown field' }),
    null,
  );
  assert.equal(imageUnsupportedCopy({ code: 'http_400', message: 'model not found' }), null);
  assert.equal(
    imageUnsupportedCopy({ code: 'http_400', body: { error: 'invalid api key' } }),
    null,
  );
  assert.equal(imageUnsupportedCopy({ code: 'http_500', message: 'internal error' }), null);
  assert.equal(imageUnsupportedCopy({}), null);
});

test('the copy names provider · model but never the raw JSON', () => {
  const copy = imageUnsupportedCopy({
    code: 'http_400',
    message: DEEPSEEK_400,
    body: { error: DEEPSEEK_400, provider_id: 'deepseek-mainland', model: 'deepseek-v4-pro' },
    provider: 'deepseek-mainland',
    model: 'deepseek-v4-pro',
  });
  assert.equal(copy.scope, 'deepseek-mainland · deepseek-v4-pro');
  assert.equal(copy.title, t('error.imageUnsupported.title'));
  assert.equal(copy.body, t('error.imageUnsupported.body'));
  assert.match(copy.body, /GLM-4\.6V/);
  assert.doesNotMatch(copy.body, /invalid_parameter_error|400/);
});

test('the image copy switches language with the console', () => {
  setLang('en');
  const en = imageUnsupportedCopy({ message: DEEPSEEK_400 });
  assert.equal(en.title, 'The model does not take images');
  assert.equal(
    en.body,
    'This model does not accept image input. Switch to a vision model (GLM-4.6V, Qwen-VL, GPT-4o, Claude, Gemini) or remove the image and resend.',
  );
  setLang('zh');
  assert.equal(
    imageUnsupportedCopy({ message: DEEPSEEK_400 }).body,
    '当前模型不支持图片输入。请切换到视觉模型（如 GLM-4.6V、Qwen-VL、GPT-4o、Claude、Gemini），或移除图片后重发。',
  );
});
