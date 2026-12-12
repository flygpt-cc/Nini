#!/usr/bin/env node
/**
 * T757 — "which build is this phone running?" must be answerable.
 *
 *   node scripts/build-info.test.mjs
 *
 * `src/build-info.ts` is rewritten by `scripts/ios-ota.sh` before every Release
 * build (same CFBundleVersion as the product Info.plist + the short git commit).
 * This test pins the contract of both shapes:
 *
 *   1. the committed defaults are complete (version / build / commit), and the
 *      version still matches app.json's pinned expo.version;
 *   2. build is `dev` or a 12-digit numeric stamp (what Apple accepts as
 *      CFBundleVersion), and never a hard-coded old `1`;
 *   3. the module reads no React Native / expo-constants (node imports it raw);
 *   4. the About line is copy in both languages, with placeholders.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const { BUILD_INFO } = await import(pathToFileURL(path.join(srcDir, 'build-info.ts')).href);
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const appJson = JSON.parse(readFileSync(path.join(appRoot, 'app.json'), 'utf8'));
const source = readFileSync(path.join(srcDir, 'build-info.ts'), 'utf8');
const settings = readFileSync(path.join(srcDir, 'screens', 'SettingsScreen.tsx'), 'utf8');

test('BUILD_INFO is complete and version-locked to app.json', () => {
  assert.equal(typeof BUILD_INFO.version, 'string');
  assert.equal(typeof BUILD_INFO.build, 'string');
  assert.equal(typeof BUILD_INFO.commit, 'string');
  assert.ok(BUILD_INFO.version.trim(), 'version must not be empty');
  assert.ok(BUILD_INFO.commit.trim(), 'commit must not be empty');
  // Same 软著 V1.0 display version the OTA script reads out of app.json.
  assert.equal(BUILD_INFO.version, appJson.expo.version);
});

test('build is dev or a 12-digit monotonic stamp — never the old hard-coded 1', () => {
  assert.notEqual(BUILD_INFO.build, '1');
  if (BUILD_INFO.build !== 'dev') {
    assert.match(BUILD_INFO.build, /^\d{12}$/, 'CFBundleVersion must be a 12-digit UTC stamp');
    assert.ok(Number(BUILD_INFO.build) >= 202601010000, 'stamp must look like YYYYMMDDHHMM');
  }
});

test('build-info.ts stays dependency-free so node can import it raw', () => {
  assert.doesNotMatch(source, /from ['"]react-native['"]/);
  assert.doesNotMatch(source, /expo-constants/);
  assert.match(source, /written by scripts\/ios-ota\.sh/);
  assert.match(source, /export const BUILD_INFO: BuildInfo/);
});

test('the About line is i18n copy in both languages', () => {
  const params = { version: '1.0.0', build: '202612122253', commit: '07dbf349' };
  setLang('zh');
  assert.equal(t('settings.about.title'), '关于');
  assert.equal(t('settings.about.appLabel'), 'App');
  assert.equal(t('settings.about.buildLine', params), '1.0.0 (202612122253) · 07dbf349');
  setLang('en');
  assert.equal(t('settings.about.title'), 'About');
  assert.equal(t('settings.about.buildLine', params), '1.0.0 (202612122253) · 07dbf349');
  setLang(null);
});

test('the screen renders BUILD_INFO in its own row, next to the daemon version', () => {
  assert.match(settings, /import \{ BUILD_INFO \} from '\.\.\/build-info'/);
  assert.match(settings, /settings\.about\.buildLine/);
  assert.match(settings, /testID="settings-about-build"/);
  // The daemon version keeps its own row — the two numbers must not be merged.
  assert.match(settings, /state\.hello\?\.version/);
  assert.match(settings, /testID="settings-daemon-version"/);
});
