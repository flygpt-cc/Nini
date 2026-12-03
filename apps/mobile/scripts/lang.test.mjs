#!/usr/bin/env node
/**
 * App language switch (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/lang.test.mjs
 *
 * Covers the whole copy pipeline the `⋯` sheet drives:
 *
 *   1. the persisted value (`nini.app.lang`) parses to `system` / `zh` / `en`
 *      and any junk falls back to `system`;
 *   2. `createLangStore` hydrates from storage once, applies the choice, writes
 *      on every pick, survives read/write failures, and only re-reads the device
 *      language while following the system;
 *   3. `getLang()` priority is explicit env (`NINI_LANG` / `NINI_UI_LANG`) >
 *      user choice > system > `zh`;
 *   4. subscribers (what `useSyncExternalStore` reads) are notified exactly once
 *      per change;
 *   5. every copy key has both languages, no English value leaks CJK, and the
 *      new language group is present in both;
 *   6. dates / numbers / relative time follow the active language.
 *
 * `i18n.ts`, `lang/choice.ts`, `layout/details.ts` and `store/selectors.ts` are
 * compiled with the workspace `tsc` (same modules the app ships), then imported
 * as plain ESM.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-lang-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/i18n.ts'),
    path.join(appRoot, 'src/lang/choice.ts'),
    path.join(appRoot, 'src/layout/details.ts'),
    path.join(appRoot, 'src/format/time.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const i18n = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);
const { setLang, getLang, getLocale, resolveLang, systemLang, subscribeLang, t, MESSAGES } = i18n;

const choiceMod = await import(pathToFileURL(path.join(outDir, 'lang', 'choice.js')).href);
const {
  LANG_STORAGE_KEY,
  DEFAULT_LANG_CHOICE,
  isLangChoice,
  parseLangChoice,
  appliedLang,
  createLangStore,
} = choiceMod;

const { languageOptions } = await import(
  pathToFileURL(path.join(outDir, 'layout', 'details.js')).href
);
const { formatDayKey, formatNumber, formatRelative, formatStamp } = await import(
  pathToFileURL(path.join(outDir, 'format', 'time.js')).href
);

/** In-memory stand-in for AsyncStorage + `setLang()`. */
function fakeDeps({ stored = null, failRead = false, failWrite = false } = {}) {
  const writes = [];
  const applied = [];
  return {
    writes,
    applied,
    deps: {
      read: async () => {
        if (failRead) throw new Error('storage unavailable');
        return stored;
      },
      write: async (value) => {
        if (failWrite) throw new Error('storage unavailable');
        writes.push(value);
      },
      apply: (lang) => applied.push(lang),
    },
  };
}

// --------------------------------------------------------- persisted choice

test('the AsyncStorage key and the accepted values are pinned', () => {
  assert.equal(LANG_STORAGE_KEY, 'nini.app.lang');
  assert.equal(DEFAULT_LANG_CHOICE, 'system');
  for (const value of ['system', 'zh', 'en']) assert.equal(isLangChoice(value), true);
  for (const value of ['', 'ZH ', 'klingon', 'null', null, undefined, 1]) {
    assert.equal(isLangChoice(value), false, `${String(value)} is not a choice`);
  }
});

test('stored junk never reaches the UI: it means follow the system', () => {
  assert.equal(parseLangChoice('en'), 'en');
  assert.equal(parseLangChoice(' ZH '), 'zh');
  assert.equal(parseLangChoice('system'), 'system');
  assert.equal(parseLangChoice(null), 'system');
  assert.equal(parseLangChoice(''), 'system');
  assert.equal(parseLangChoice('en-US'), 'system');
  assert.equal(parseLangChoice({ lang: 'en' }), 'system');
});

test('appliedLang maps system to null (read the device) and explicit to itself', () => {
  assert.equal(appliedLang('system'), null);
  assert.equal(appliedLang('zh'), 'zh');
  assert.equal(appliedLang('en'), 'en');
});

test('hydrate reads once, applies the stored choice and notifies', async () => {
  const { deps, writes, applied } = fakeDeps({ stored: 'en' });
  const store = createLangStore(deps);
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  assert.equal(store.getChoice(), 'system', 'the default until storage is read');
  assert.equal(await store.hydrate(), 'en');
  assert.equal(store.getChoice(), 'en');
  assert.deepEqual(applied, ['en']);
  assert.deepEqual(writes, [], 'hydrate never writes back');
  assert.equal(notified, 1);
});

test('a failing storage read silently falls back to the system language', async () => {
  const { deps, applied } = fakeDeps({ failRead: true });
  const store = createLangStore(deps);
  assert.equal(await store.hydrate(), 'system');
  assert.deepEqual(applied, [null]);
});

test('setChoice applies, persists the raw value and notifies once', () => {
  const { deps, writes, applied } = fakeDeps();
  const store = createLangStore(deps);
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  assert.equal(store.setChoice('zh'), 'zh');
  assert.equal(store.setChoice('en'), 'en');
  assert.equal(store.setChoice('system'), 'system');
  assert.deepEqual(applied, ['zh', 'en', null]);
  assert.deepEqual(writes, ['zh', 'en', 'system']);
  assert.equal(notified, 3);
});

test('a failing write does not undo the switch (the choice still applies)', async () => {
  const { deps, applied } = fakeDeps({ failWrite: true });
  const store = createLangStore(deps);
  assert.doesNotThrow(() => store.setChoice('en'));
  assert.equal(store.getChoice(), 'en');
  assert.deepEqual(applied, ['en']);
});

test('refresh re-reads the device only while following the system', () => {
  const { deps, applied } = fakeDeps();
  const store = createLangStore(deps);
  store.refresh();
  assert.deepEqual(applied, [null], 'system → re-apply');
  store.setChoice('en');
  applied.length = 0;
  store.refresh();
  assert.deepEqual(applied, [], 'an explicit choice survives a device-language change');
});

test('subscribers receive exactly one notification per change', () => {
  const { deps } = fakeDeps();
  const store = createLangStore(deps);
  const seen = [];
  const unsubscribe = store.subscribe(() => seen.push(store.getChoice()));
  store.setChoice('en');
  store.setChoice('zh');
  unsubscribe();
  store.setChoice('system');
  assert.deepEqual(seen, ['en', 'zh']);
});

// ------------------------------------------------------------- resolution

test('env beats the user choice, which beats the system and zh', () => {
  const saved = { NINI_LANG: process.env.NINI_LANG, NINI_UI_LANG: process.env.NINI_UI_LANG };
  try {
    delete process.env.NINI_LANG;
    delete process.env.NINI_UI_LANG;

    setLang(null);
    assert.equal(systemLang(), null, 'node is not a React Native runtime');
    assert.equal(getLang(), 'zh');
    assert.equal(getLocale(), 'zh-CN');

    setLang('en');
    assert.equal(getLang(), 'en');
    assert.equal(getLocale(), 'en-US');

    process.env.NINI_LANG = 'zh';
    assert.equal(getLang(), 'zh', 'NINI_LANG wins over the stored choice');
    assert.equal(resolveLang(), 'zh');

    delete process.env.NINI_LANG;
    process.env.NINI_UI_LANG = 'en';
    assert.equal(getLang(), 'en', 'the legacy NINI_UI_LANG spelling still works');
    assert.equal(resolveLang(), 'en');

    delete process.env.NINI_UI_LANG;
    assert.equal(getLang(), 'en', 'the user choice returns once the override is gone');
  } finally {
    if (saved.NINI_LANG === undefined) delete process.env.NINI_LANG;
    else process.env.NINI_LANG = saved.NINI_LANG;
    if (saved.NINI_UI_LANG === undefined) delete process.env.NINI_UI_LANG;
    else process.env.NINI_UI_LANG = saved.NINI_UI_LANG;
    setLang(null);
  }
});

test('setLang notifies every subscriber (what useSyncExternalStore reads)', () => {
  let calls = 0;
  const unsubscribe = subscribeLang(() => {
    calls += 1;
  });
  setLang('en');
  setLang('zh');
  unsubscribe();
  setLang(null);
  assert.equal(calls, 2);
});

// ------------------------------------------------------------ settings UI

test('the language group lists system / zh / en with the current one ticked', () => {
  setLang('zh');
  const zh = languageOptions();
  assert.deepEqual(
    zh.map((option) => option.choice),
    ['system', 'zh', 'en'],
  );
  assert.deepEqual(
    zh.map((option) => option.selected),
    [true, false, false],
  );
  assert.match(zh[0].label, /跟随系统/);
  assert.match(zh[0].label, /中文/, 'system names what it resolves to');
  assert.equal(zh[1].label, '中文');
  assert.equal(zh[2].label, 'English');
  for (const option of zh) assert.ok(option.hint.trim().length > 0);

  setLang('en');
  const en = languageOptions('en', 'en');
  assert.deepEqual(
    en.map((option) => option.selected),
    [false, false, true],
  );
  assert.equal(en[0].label, 'Follow system · English');
  assert.equal(en[1].label, 'Chinese');
  assert.equal(en[2].label, 'English');
  assert.equal(en[1].hint, 'Simplified Chinese interface');

  setLang(null);
});

// ------------------------------------------------------------------ copy

test('every key exists in zh and en, and English copy has no Chinese characters', () => {
  const broken = [];
  const cjk = [];
  for (const [key, entry] of Object.entries(MESSAGES)) {
    if (!entry.zh?.trim() || !entry.en?.trim()) broken.push(key);
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(entry.en ?? '')) cjk.push(key);
  }
  assert.deepEqual(broken, []);
  assert.deepEqual(cjk, [], 'English copy must not contain Chinese characters');
});

test('the language group copy exists in both languages', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('lang.'));
  assert.ok(keys.length >= 8, `expected the language copy, found ${keys.length}`);
  setLang('zh');
  assert.equal(t('lang.title'), '语言 / Language');
  assert.equal(t('lang.system'), '跟随系统');
  assert.equal(t('lang.zh'), '中文');
  setLang('en');
  assert.equal(t('lang.title'), 'Language');
  assert.equal(t('lang.system'), 'Follow system');
  assert.equal(t('lang.zh'), 'Chinese');
  setLang(null);
});

// -------------------------------------------------------------- formatting

test('dates and numbers follow the active language', () => {
  setLang('zh');
  assert.equal(formatDayKey('2026-12-03'), '2026年12月3日');
  assert.equal(formatNumber(1234), '1,234');

  setLang('en');
  assert.match(formatDayKey('2026-12-03'), /Dec/);
  assert.match(formatDayKey('2026-12-03'), /2026/);
  assert.equal(formatNumber(1234), '1,234');

  setLang(null);
});

test('relative time follows the language (刚刚 / 5 分钟前 vs just now / 5 min ago)', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const iso = (secondsAgo) => new Date(now - secondsAgo * 1000).toISOString();

  setLang('zh');
  assert.equal(formatRelative(iso(30), now), '刚刚');
  assert.equal(formatRelative(iso(5 * 60), now), '5 分钟前');
  assert.equal(formatRelative(iso(3 * 3600), now), formatStamp(iso(3 * 3600)));
  assert.equal(formatRelative(iso(2 * 86400), now), '2 天前');

  setLang('en');
  assert.equal(formatRelative(iso(30), now), 'just now');
  assert.equal(formatRelative(iso(5 * 60), now), '5 min ago');
  assert.equal(formatRelative(iso(2 * 86400), now), '2 d ago');

  setLang(null);
});

test('an unparseable timestamp renders as an empty string, never "Invalid Date"', () => {
  setLang('zh');
  assert.equal(formatStamp('not-a-date'), '');
  assert.equal(formatRelative('not-a-date'), '');
  setLang(null);
});
