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

const {
  MESSAGES,
  getLang,
  interpolate,
  resolveLang,
  setDev,
  setLang,
  subscribeLang,
  translate,
  t,
} = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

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

/* ───────────────────────── browser-side language plumbing ─────────────────
 * `resolveLang` / `setLang` read `location`, `localStorage` and
 * `document.documentElement` through `globalThis`, so these tests install
 * throwaway stubs and put the real globals back afterwards. Order matters:
 * `?lang=` beats the stored choice, which beats the browser, which beats `zh`.
 */

function installBrowser({ search = '', stored = null, language = 'zh-CN' } = {}) {
  const saved = {
    location: Object.getOwnPropertyDescriptor(globalThis, 'location'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  };
  const store = new Map();
  if (stored !== null) store.set('nini.web.lang', stored);
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  const document = { documentElement: { lang: '' } };
  const location = { search };
  const navigator = { language };

  const define = (key, value) => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  define('location', location);
  define('localStorage', localStorage);
  define('document', document);
  define('navigator', navigator);

  return {
    store,
    document,
    restore() {
      // Recompute while the stubs are still installed: after they are gone node's
      // built-in `localStorage` getter would warn, and `active` must not stay
      // pinned to the language of the test that just ran.
      setLang(null);
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

test('?lang= wins over the stored choice and the browser language', () => {
  const env = installBrowser({ search: '?lang=en', stored: 'zh', language: 'zh-CN' });
  try {
    setLang(null);
    assert.equal(getLang(), 'en');
    assert.equal(env.document.documentElement.lang, 'en');
    assert.equal(t('empty.sessions.title'), 'No sessions yet');
  } finally {
    env.restore();
  }
});

test('the stored choice beats the browser language', () => {
  const env = installBrowser({ search: '', stored: 'zh', language: 'en-US' });
  try {
    setLang(null);
    assert.equal(getLang(), 'zh');
    assert.equal(env.document.documentElement.lang, 'zh-CN');
  } finally {
    env.restore();
  }
});

test('the browser language is the fallback (en* → en, anything else → zh)', () => {
  const en = installBrowser({ language: 'en-GB' });
  try {
    setLang(null);
    assert.equal(getLang(), 'en');
  } finally {
    en.restore();
  }
  const fr = installBrowser({ language: 'fr-FR' });
  try {
    setLang(null);
    assert.equal(getLang(), 'zh');
  } finally {
    fr.restore();
  }
});

test('setLang persists the choice, syncs document.lang and notifies subscribers', () => {
  const env = installBrowser({ language: 'zh-CN' });
  const calls = [];
  const unsubscribe = subscribeLang(() => calls.push(getLang()));
  try {
    setLang('en');
    assert.equal(env.store.get('nini.web.lang'), 'en');
    assert.equal(env.document.documentElement.lang, 'en');
    assert.equal(getLang(), 'en');
    assert.deepEqual(calls, ['en']);

    setLang('zh');
    assert.equal(env.store.get('nini.web.lang'), 'zh');
    assert.equal(env.document.documentElement.lang, 'zh-CN');
    assert.deepEqual(calls, ['en', 'zh']);

    setLang(null);
    assert.equal(env.store.has('nini.web.lang'), false, 'null clears the stored choice');
    assert.deepEqual(calls, ['en', 'zh', 'zh']);
  } finally {
    unsubscribe();
    env.restore();
  }
});
