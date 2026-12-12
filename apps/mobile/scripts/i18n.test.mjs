#!/usr/bin/env node
/**
 * Copy layer regression for the app (no device, no Metro).
 *
 *   node apps/mobile/scripts/i18n.test.mjs
 *
 * `src/i18n.ts` has no imports at all, so node's type stripping can import it
 * directly. What must hold:
 *
 *   1. Chinese is the default off-device (no React Native runtime → no device
 *      locale), which is also what keeps the wording tests deterministic;
 *   2. `setLang('en')` switches zh → en → zh on the same keys;
 *   3. `{placeholders}` are interpolated, never concatenated by the caller;
 *   4. a missing key falls back to the key itself and warns once in dev;
 *   5. a key without the active language falls back to its Chinese value.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const { MESSAGES, interpolate, resolveLang, setLang, translate, t } = await import(
  pathToFileURL(path.join(srcDir, 'i18n.ts')).href
);

test('Chinese is the default outside a React Native runtime', () => {
  setLang(null);
  assert.equal(resolveLang(), 'zh');
  assert.equal(t('empty.sessions.title'), '暂无会话');
  assert.equal(t('action.send'), '发送');
});

test('setLang switches zh → en → zh on the same keys', () => {
  setLang('en');
  assert.equal(t('empty.sessions.title'), 'No sessions yet');
  assert.equal(t('action.send'), 'Send');
  assert.equal(t('status.connection.online'), 'Online');
  setLang('zh');
  assert.equal(t('empty.sessions.title'), '暂无会话');
  assert.equal(t('action.send'), '发送');
});

test('placeholders are interpolated with parameters, not glued together', () => {
  setLang('zh');
  assert.equal(t('notify.permission.multi', { count: 3 }), '3 个操作在等你审批');
  assert.equal(t('empty.models.search', { query: 'glm' }), '没有匹配「glm」的模型。');
  assert.equal(t('approval.scope.session.sub', { tool: 'bash' }), '本会话内 bash 都不再询问');
  setLang('en');
  assert.equal(
    t('notify.permission.multi', { count: 3 }),
    '3 actions are waiting for your approval',
  );
  assert.equal(t('mobile.approval.turnSub', { tool: 'bash' }), 'No more bash prompts');
  setLang('zh');
});

test('an absent placeholder is left visible instead of printing undefined', () => {
  assert.equal(interpolate('a {b} c', {}), 'a {b} c');
  assert.equal(interpolate('a {b}', { b: 0 }), 'a 0');
});

test('a missing key returns the key and warns once in dev', () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    assert.equal(t('no.such.key'), 'no.such.key');
    assert.equal(t('no.such.key'), 'no.such.key');
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1, `expected one warning, got ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /missing key: no\.such\.key/);
});

test('a key without the active language falls back to Chinese', () => {
  const entry = { zh: '只有中文' };
  assert.equal(translate({ 'only.zh': entry }, 'en', 'only.zh'), '只有中文');
  assert.equal(translate({ 'only.zh': entry }, 'zh', 'only.zh'), '只有中文');
});

test('the §28 queue copy is present in both languages', () => {
  setLang('zh');
  assert.equal(t('mobile.queue.title', { count: 2 }), '队列 2');
  assert.equal(t('mobile.queue.priorityHint'), '↑ 插队');
  assert.equal(t('mobile.queue.full', { count: 10 }), '队列已满（10 条），先删一条或中止当前回合');
  assert.equal(t('mobile.queue.cleared', { count: 2 }), '已清空 2 条排队');

  setLang('en');
  assert.equal(t('mobile.queue.title', { count: 2 }), 'Queue 2');
  assert.equal(t('mobile.queue.prioritySend'), 'Send to the front');
  assert.equal(
    t('mobile.queue.full', { count: 10 }),
    'The queue is full (10 items). Remove one or abort the current turn.',
  );
  assert.equal(t('mobile.queue.cleared', { count: 2 }), 'Cleared 2 queued prompts');
  setLang('zh');
});

test('every message has both languages and no empty value', () => {
  const broken = Object.entries(MESSAGES).filter(
    ([, entry]) => !entry.zh?.trim() || !entry.en?.trim(),
  );
  assert.deepEqual(
    broken.map(([key]) => key),
    [],
  );
});

test('the ＋ menu (library / camera) is copy-complete in both languages', () => {
  setLang('zh');
  assert.equal(t('mobile.upload.library'), '从相册选择');
  assert.equal(t('mobile.upload.camera'), '拍照');
  assert.equal(
    t('mobile.upload.cameraHint', { limit: '4 × 10 MiB' }),
    '拍照并随消息上传给模型识别，上限 4 × 10 MiB',
  );
  // A denied camera must send the user somewhere, not just say "no".
  assert.match(t('mobile.upload.cameraPermissionDenied'), /设置 › Nini › 相机/);
  assert.match(t('mobile.upload.cameraFailed'), /打不开相机/);

  setLang('en');
  assert.equal(t('mobile.upload.library'), 'Photo library');
  assert.equal(t('mobile.upload.camera'), 'Take a photo');
  assert.equal(
    t('mobile.upload.cameraHint', { limit: '4 × 10 MiB' }),
    'Attach a photo, up to 4 × 10 MiB',
  );
  assert.match(t('mobile.upload.cameraPermissionDenied'), /Settings › Nini › Camera/);
  assert.match(t('mobile.upload.cameraFailed'), /Could not open the camera/);
  setLang('zh');

  // Same placeholders on both sides — a `{limit}` that only exists in one
  // language renders literally in the other.
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of [
    'mobile.upload.addHint',
    'mobile.upload.cameraHint',
    'mobile.upload.cameraPermissionDenied',
    'mobile.upload.tooMany',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.deepEqual(placeholders(entry.zh), placeholders(entry.en), key);
  }
  // The limit-bearing rows interpolate an explicit parameter; the denial copy
  // is a fixed sentence (nothing may leak into it as `{…}`).
  assert.deepEqual(placeholders(MESSAGES['mobile.upload.addHint'].zh), ['limit']);
  assert.deepEqual(placeholders(MESSAGES['mobile.upload.cameraHint'].zh), ['limit']);
  assert.deepEqual(placeholders(MESSAGES['mobile.upload.tooMany'].zh), ['count']);
  assert.deepEqual(placeholders(MESSAGES['mobile.upload.cameraPermissionDenied'].zh), []);
  assert.deepEqual(placeholders(MESSAGES['mobile.upload.cameraFailed'].zh), []);
});
