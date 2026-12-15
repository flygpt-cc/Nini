#!/usr/bin/env node
/**
 * T757 / T1199 / T1200 — "which build is this phone running?" must be answerable,
 * and the answer must be about *this* build.
 *
 *   node scripts/build-info.test.mjs
 *
 * `src/build-info.ts` is rewritten by `scripts/ios-build-stamp.sh` before every
 * build — the same script both install channels call — with the same
 * CFBundleVersion it stamps into the product Info.plist and app.json, plus the
 * short git commit. This test pins the contract of the *committed* file:
 *
 *   1. the committed file is the sentinel `dev` / `unknown`. A committed real
 *      value is stale by construction: that is how the About row came to print
 *      202612121512 / 68173d89 (commit 85256932) for a package built from a
 *      different commit (T1199). Committing a stamped file turns this red.
 *   2. the About row renders that sentinel as words (未标注 / 未知) instead of a
 *      number, and a real value passes through untouched;
 *   3. build is `dev` or a 12-digit stamp (what Apple accepts as
 *      CFBundleVersion), and the version still matches app.json's pinned
 *      expo.version;
 *   4. the module reads no React Native / expo-constants (node imports it raw);
 *   5. the About line is copy in both languages, with placeholders.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const { BUILD_INFO, BUILD_STAMP_MARKER, UNSTAMPED_BUILD, UNKNOWN_COMMIT, aboutFacts } =
  await import(pathToFileURL(path.join(srcDir, 'build-info.ts')).href);
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const appJson = JSON.parse(readFileSync(path.join(appRoot, 'app.json'), 'utf8'));
const source = readFileSync(path.join(srcDir, 'build-info.ts'), 'utf8');
const settings = readFileSync(path.join(srcDir, 'screens', 'SettingsScreen.tsx'), 'utf8');

test('the committed build-info.ts is the sentinel, never a stamped build', () => {
  // T1199: 'build: 202612121512, commit: 68173d89' was committed by 85256932 and
  // every later build inherited it, so About described an older package.
  assert.equal(BUILD_INFO.build, UNSTAMPED_BUILD, 'commit the sentinel, not a build number');
  assert.equal(BUILD_INFO.commit, UNKNOWN_COMMIT, 'commit the sentinel, not a git sha');
});

test('BUILD_INFO is complete and version-locked to app.json', () => {
  assert.equal(typeof BUILD_INFO.version, 'string');
  assert.equal(typeof BUILD_INFO.build, 'string');
  assert.equal(typeof BUILD_INFO.commit, 'string');
  assert.ok(BUILD_INFO.version.trim(), 'version must not be empty');
  // Same 软著 V1.0 display version the build scripts read out of app.json.
  assert.equal(BUILD_INFO.version, appJson.expo.version);
});

test('aboutFacts says 未标注 / 未知 instead of showing an inherited number', () => {
  const copy = { unstamped: '未标注', unknown: '未知' };
  assert.deepEqual(aboutFacts(BUILD_INFO, copy), {
    version: '1.0.0',
    build: '未标注',
    commit: '未知',
  });
  // A stamped module passes through untouched — the number and the sha are the
  // build's own, so there is nothing to mask.
  const stamped = { version: '1.0.0', build: '202612141705', commit: '4bb4ed21' };
  assert.deepEqual(aboutFacts(stamped, copy), stamped);
  // The two sentinels are independent: a real number with no sha still says so.
  assert.deepEqual(aboutFacts({ ...stamped, commit: UNKNOWN_COMMIT }, copy), {
    version: '1.0.0',
    build: '202612141705',
    commit: '未知',
  });
  // 'dev' is the only value that means "unstamped"; a real number is never masked.
  assert.deepEqual(aboutFacts({ ...stamped, build: '202612141706' }, copy).build, '202612141706');
});

test('build is dev or a 12-digit monotonic stamp — never the old hard-coded 1', () => {
  assert.notEqual(BUILD_INFO.build, '1');
  if (BUILD_INFO.build !== UNSTAMPED_BUILD) {
    assert.match(BUILD_INFO.build, /^\d{12}$/, 'CFBundleVersion must be a 12-digit UTC stamp');
    assert.ok(Number(BUILD_INFO.build) >= 202601010000, 'stamp must look like YYYYMMDDHHMM');
  }
});

test('build-info.ts stays dependency-free so node can import it raw', () => {
  assert.doesNotMatch(source, /from ['"]react-native['"]/);
  assert.doesNotMatch(source, /expo-constants/);
  // The one script allowed to write this file, named in the file itself.
  assert.match(source, /scripts\/ios-build-stamp\.sh/);
  assert.match(source, /export const BUILD_INFO: BuildInfo/);
});

test('T1208: the bundle marker matches the committed sentinel and is checkable', () => {
  assert.equal(BUILD_STAMP_MARKER, 'nini-build:dev:unknown');
  assert.equal(BUILD_STAMP_MARKER, `nini-build:${BUILD_INFO.build}:${BUILD_INFO.commit}`);
  // scripts/ios-build-stamp.sh --verify scans the built bundle for this literal.
  assert.match(source, /export const BUILD_STAMP_MARKER = 'nini-build:/);
});

test('the About line is i18n copy in both languages', () => {
  const params = { version: '1.0.0', build: '202612122253', commit: '07dbf349' };
  setLang('zh');
  assert.equal(t('settings.about.title'), '关于');
  assert.equal(t('settings.about.appLabel'), 'App');
  assert.equal(t('settings.about.buildLine', params), '1.0.0 (202612122253) · 07dbf349');
  assert.equal(t('settings.about.unstamped'), '未标注');
  assert.equal(t('settings.about.unknown'), '未知');
  setLang('en');
  assert.equal(t('settings.about.title'), 'About');
  assert.equal(t('settings.about.buildLine', params), '1.0.0 (202612122253) · 07dbf349');
  assert.equal(t('settings.about.unstamped'), 'unstamped');
  assert.equal(t('settings.about.unknown'), 'unknown');
  setLang(null);
});

test('the screen renders BUILD_INFO in its own row, next to the daemon version', () => {
  assert.match(settings, /import \{ BUILD_INFO, aboutFacts \} from '\.\.\/build-info'/);
  assert.match(settings, /aboutFacts\(BUILD_INFO, \{/);
  assert.match(settings, /settings\.about\.unstamped/);
  assert.match(settings, /settings\.about\.unknown/);
  assert.match(settings, /settings\.about\.buildLine/);
  assert.match(settings, /testID="settings-about-build"/);
  // No field is printed straight from the module any more: every field goes
  // through aboutFacts, so the sentinel can never reach the screen as a number.
  assert.doesNotMatch(settings, /build: BUILD_INFO\.build/);
  assert.doesNotMatch(settings, /commit: BUILD_INFO\.commit/);
  // The daemon version keeps its own row — the two numbers must not be merged.
  assert.match(settings, /state\.hello\?\.version/);
  assert.match(settings, /testID="settings-daemon-version"/);
});
