#!/usr/bin/env node
/**
 * Copy layer regression for the web console (no browser, no bundler).
 *
 *   node apps/web/scripts/i18n.test.mjs
 *
 * `src/lib/i18n.ts` is dependency-free TypeScript, so node's built-in type
 * stripping imports it directly. What must hold:
 *
 *   1. Chinese is the default (no DOM → no browser language, no English);
 *   2. `setLang('en')` switches every already-read key to English and back;
 *   3. `{placeholders}` are interpolated, never concatenated by the caller;
 *   4. a missing key falls back to the key itself **and** warns once in dev;
 *   5. a key without an English value falls back to Chinese (not to the key).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const { MESSAGES, interpolate, resolveLang, setDev, setLang, translate, t } = await import(
  pathToFileURL(path.join(libDir, 'i18n.ts')).href
);

test('Chinese is the default outside a browser', () => {
  setLang(null);
  assert.equal(resolveLang(), 'zh');
  assert.equal(t('empty.sessions.title'), '暂无会话');
  assert.equal(t('action.send'), '发送');
});

test('setLang switches zh → en → zh on the same keys', () => {
  setLang('en');
  assert.equal(t('empty.sessions.title'), 'No sessions yet');
  assert.equal(t('action.send'), 'Send');
  assert.equal(t('approval.scope.session.label'), 'Allow this session');
  setLang('zh');
  assert.equal(t('empty.sessions.title'), '暂无会话');
  assert.equal(t('action.send'), '发送');
});

test('placeholders are interpolated with parameters, not glued together', () => {
  setLang('zh');
  assert.equal(t('approval.eyebrow', { n: 3 }), '需要你的批准 · 本回合第 3 个审批');
  assert.equal(t('empty.models.search', { query: 'glm' }), '没有匹配「glm」的模型。');
  assert.equal(t('approval.policyNotice', { tool: 'bash' }), '已按本轮授权放行 bash');
  setLang('en');
  assert.equal(t('approval.eyebrow', { n: 3 }), 'Approval needed · request 3 this turn');
  assert.equal(t('empty.models.search', { query: 'glm' }), 'No model matches “glm”.');
  assert.equal(
    t('approval.policyNotice', { tool: 'bash' }),
    "Allowed bash under this turn's grant",
  );
  setLang('zh');
});

test('an absent placeholder is left visible instead of printing undefined', () => {
  assert.equal(interpolate('a {b} c', {}), 'a {b} c');
  assert.equal(interpolate('a {b}', { b: 0 }), 'a 0');
});

test('a missing key returns the key and warns once in dev', () => {
  setDev(true);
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
  setDev(false);
});

test('a key without the active language falls back to Chinese', () => {
  // `translate` is the pure lookup; only `t` warns (see the test above), so a
  // synthetic partial entry can be asserted without touching the console.
  const entry = { zh: '只有中文' };
  assert.equal(translate({ 'only.zh': entry }, 'en', 'only.zh'), '只有中文');
  assert.equal(translate({ 'only.zh': entry }, 'zh', 'only.zh'), '只有中文');
});

test('production mode stays silent (no console.warn spam in a release build)', () => {
  setDev(false);
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    assert.equal(t('another.missing.key'), 'another.missing.key');
  } finally {
    console.warn = original;
    setDev(true);
  }
  assert.deepEqual(warnings, []);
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
