#!/usr/bin/env node
/**
 * T761 — 设置页的信息架构（用户 2026-12-12 实测：「展示的信息很乱，要有取舍」）。
 *
 *   node scripts/settings-ia.test.mjs
 *
 * 四条规矩，each one a user-visible bug that was reported from the phone:
 *
 *   1. **一个设置项在一屏里只渲染一次。** The left rail drew 主题 / 语言 as
 *      tap-to-cycle cards *and* the 外观 tab drew them again as chips; a user
 *      could not tell which one was "the" control. The rail is gone (T761 chose
 *      取舍 over a jump-card), so every control has exactly one node — proven
 *      below by counting its `testID` in the screen source.
 *   2. **分类对**：本地保留期 / 本地容量是**存储**，不是外观。外观只留主题 / 语言。
 *   3. **说明一行**：每块的说明是一行摘要，长解释收进默认折叠的 ⓘ，且展开状态
 *      不持久化（离开这一页就回到折叠）。
 *   4. **危险 / 低频操作集中**，走同一个二次确认助手，确认文案写清后果。
 *
 * There is no RN renderer here (the settings tests all read the screen source),
 * so "renders once" is asserted as "the control's testID appears exactly once".
 * That is the same rule the QA screenshots were about: one node per setting.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-settings-ia-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/i18n.ts'),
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

const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const settings = readFileSync(path.join(appRoot, 'src/screens/SettingsScreen.tsx'), 'utf8');

function sliceBetween(source, from, to) {
  const start = source.indexOf(from);
  assert.ok(start >= 0, `missing ${from}`);
  const end = source.indexOf(to, start + from.length);
  assert.ok(end > start, `missing ${to} after ${from}`);
  return source.slice(start, end);
}

const appearance = () => sliceBetween(settings, "{tab === 'appearance' ?", "{tab === 'storage' ?");
const storage = () => sliceBetween(settings, "{tab === 'storage' ?", "{tab === 'connectors' ?");
const identity = () =>
  sliceBetween(settings, "{tab === 'identity' && superAdminAllowed ?", "{tab === 'service' ?");
const service = () => sliceBetween(settings, "{tab === 'service' ?", '</ScrollView>');

function countTestId(source, id) {
  return (source.match(new RegExp(`testID="${id}"`, 'g')) ?? []).length;
}

// ------------------------------------------------- 1. one control, one node
test('T761: every setting control renders exactly once (no rail duplicate)', () => {
  // The rail cards are the duplicate: 主题 / 语言 were rendered in the rail AND
  // in 外观. They must be gone from the screen entirely.
  assert.doesNotMatch(settings, /settings-quick-/, 'the quick-card rail must not come back');
  assert.doesNotMatch(settings, /settings-rail/);

  for (const id of [
    'settings-theme',
    'settings-language',
    'settings-retention',
    'settings-retention-months',
    'settings-retention-permanent',
    'settings-cache',
    'settings-cache-cap',
    'settings-cache-cap-save',
    'settings-cache-cap-default',
    'settings-cache-clear',
    'settings-identity-clear',
    'settings-danger',
    'settings-pairing-row',
  ]) {
    const count = countTestId(settings, id);
    assert.equal(count, 1, `testID ${id} must render exactly once, saw ${count}`);
  }

  // No testID is reused anywhere in the screen — a second node for one control
  // is exactly the bug this task is about.
  const ids = [...settings.matchAll(/testID="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, `duplicate testIDs: ${ids.join(', ')}`);

  // 主题 / 语言 live in 外观, once, as chips (not tap-to-cycle cards).
  assert.match(appearance(), /testID="settings-theme"/);
  assert.match(appearance(), /testID="settings-language"/);
  assert.doesNotMatch(appearance(), /nextPref|nextLang/);
});

// --------------------------------------------------------- 2. 分类：存储
test('T761: retention + cache cap are 存储, not 外观', () => {
  // The union and TABS gained one key; the five existing keys are untouched.
  // T801 added `pairing` (gated by actor_role); every T761 key is untouched.
  assert.match(
    settings,
    /type Tab = 'appearance' \| 'storage' \| 'connectors' \| 'import' \| 'identity' \| 'pairing' \| 'service'/,
  );
  for (const key of ['appearance', 'connectors', 'import', 'identity', 'service', 'storage']) {
    assert.ok(
      settings.includes(`{ key: '${key}', labelKey: 'settings.tab.`),
      `TABS is missing ${key}`,
    );
  }
  // The strip still derives its testIDs from the key, so no existing testID moved.
  assert.match(settings, /testID={`settings-tab-\$\{item\.key\}`}/);

  // 外观 = 主题 + 语言 only.
  assert.doesNotMatch(appearance(), /settings\.localRetention/);
  assert.doesNotMatch(appearance(), /settings\.localCache/);

  // 存储 = 本地保留期 + 本地容量, and both keep their existing controls.
  const store = storage();
  assert.match(store, /settings\.localRetention\.title/);
  assert.match(store, /settings\.localCache\.title/);
  assert.ok(
    store.indexOf('settings.localRetention.title') < store.indexOf('settings.localCache.title'),
    '本地容量 sits below 本地保留期',
  );
  assert.match(store, /testID="settings-retention-months"/);
  assert.match(store, /testID="settings-retention-permanent"/);
  assert.match(store, /testID="settings-cache-cap"/);
});

// -------------------------------------------- 3. 说明一行 + 默认折叠的 ⓘ
test('T761: each block is one line, the long text is a collapsed ⓘ', () => {
  // Collapsed by default: an empty map, and switching tab/language drops it.
  assert.match(settings, /useState<Record<string, boolean>>\(\{\}\)/);
  assert.match(settings, /setOpenNotes\(\{\}\);\s*\}\s*,\s*\[tab, langChoice\]\)/);
  // Not persisted anywhere (no storage import, no key).
  assert.doesNotMatch(settings, /AsyncStorage/);
  assert.doesNotMatch(settings, /settings\.notes/);

  // Expand is a real toggle: `expanded` is announced and the body only renders
  // when open.
  assert.match(settings, /accessibilityState=\{\{ expanded: open \}\}/);
  assert.match(settings, /\{details && open \?/);
  assert.match(settings, /onPress=\{onToggle\}/);

  // Both long explanations moved behind the ⓘ; each toggle is wired once.
  for (const id of ['settings-retention-info', 'settings-cache-info']) {
    const count = (settings.match(new RegExp(`"${id}"`, 'g')) ?? []).length;
    assert.equal(count, 1, `${id} must be wired exactly once, saw ${count}`);
  }
  assert.match(settings, /details=\{t\('settings\.localRetention\.hint'\)\}/);
  assert.match(settings, /details=\{t\('settings\.localCache\.hint'/);
});

test('T761: the one-line summaries are shipped, short, in both languages', () => {
  for (const key of [
    'settings.storage.retentionHint',
    'settings.storage.cacheHint',
    'settings.appearance.themeHint',
    'settings.appearance.languageHint',
    'settings.service.dangerHint',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key} has Chinese in en`);
    // One line on a 390pt phone: at 12.5px a Chinese line is ~26 chars, so 30
    // is the ceiling that still fits without wrapping.
    assert.ok(entry.zh.length <= 30, `${key} zh is ${entry.zh.length} chars (max 30)`);
  }
});

// ------------------------------------- 4. 危险 / 低频操作：集中 + 统一确认
test('T761: dangerous actions are confirmed through one helper with consequences', () => {
  // Exactly one Alert.alert in the screen: everything goes through confirmDanger.
  const alerts = settings.match(/Alert\.alert\(/g) ?? [];
  assert.equal(alerts.length, 1, `expected one Alert.alert (the shared helper), saw ${alerts.length}`);
  const helperAt = settings.indexOf('const confirmDanger = useCallback(');
  assert.ok(helperAt >= 0, 'missing the shared confirmDanger helper');
  assert.ok(settings.indexOf('Alert.alert(') > helperAt, 'Alert.alert must live inside confirmDanger');

  // The four low-frequency / destructive actions all use it.
  for (const copy of [
    'settings.danger.cacheClearTitle',
    'settings.danger.permanentTitle',
    'settings.danger.identityClearTitle',
    'settings.service.restartMessage',
    'settings.service.disconnectMessage',
  ]) {
    assert.ok(settings.includes(copy), `missing ${copy}`);
  }
  assert.ok(
    (settings.match(/confirmDanger\(/g) ?? []).length >= 5,
    'clear cache, permanent, clear identity, restart and disconnect must each confirm',
  );
  assert.match(settings, /style: 'destructive'/);
  assert.match(settings, /testID="settings-danger"/);
  assert.match(settings, /testID="settings-cache-clear"/);
  assert.match(settings, /testID="settings-identity-clear"/);

  // The consequences are spelled out, not "are you sure?".
  setLang('zh');
  assert.match(t('settings.danger.cacheClearMessage'), /重新同步/);
  assert.match(t('settings.danger.permanentMessage'), /容量上限/);
  assert.match(t('settings.danger.identityClearMessage'), /无法撤销/);
  assert.match(t('settings.service.restartMessage'), /中断/);
  setLang('en');
  assert.match(t('settings.danger.cacheClearMessage'), /resync/);
  assert.match(t('settings.danger.permanentMessage'), /size cap/);
  assert.match(t('settings.danger.identityClearMessage'), /cannot be undone/);
  setLang(null);

  // 清空身份 acts on the file selected in 身份, through the existing PUT.
  assert.match(identity(), /testID="settings-identity-clear"/);
  assert.match(settings, /request\('PUT', '\/api\/identity', \{ file: identityFile, content: '' \}\)/);
});

// ------------------------------------------- T777: 清缓存 = 按当前策略清理
test('T777: the cache button says it is a policy sweep, not a wipe-all', () => {
  // The label, title and body all name the policy (age + cap) and deny the
  // "clear everything" reading; the empty state says the same.
  setLang('zh');
  assert.equal(t('settings.danger.cacheClear'), '立即按当前策略清理');
  assert.match(t('settings.danger.cacheClearTitle'), /按当前策略/);
  assert.match(t('settings.danger.cacheClearMessage'), /不是清空全部正文/);
  assert.match(t('settings.danger.cacheClearMessage'), /重新同步/);
  assert.match(t('settings.danger.cacheClearEmpty'), /当前策略/);
  assert.match(
    t('settings.danger.cacheClearEstimate', { sessions: 3, size: '1.5 MiB' }),
    /3.*1\.5 MiB/,
  );

  setLang('en');
  assert.equal(t('settings.danger.cacheClear'), 'Clean by current policy now');
  assert.match(t('settings.danger.cacheClearTitle'), /current policy/i);
  assert.match(t('settings.danger.cacheClearMessage'), /does not clear all/i);
  assert.match(t('settings.danger.cacheClearMessage'), /resync/i);
  assert.match(t('settings.danger.cacheClearEmpty'), /current policy/i);
  assert.match(
    t('settings.danger.cacheClearEstimate', { sessions: 3, size: '1.5 MiB' }),
    /3.*1\.5 MiB/,
  );
  for (const key of [
    'settings.danger.cacheClear',
    'settings.danger.cacheClearTitle',
    'settings.danger.cacheClearMessage',
    'settings.danger.cacheClearEmpty',
    'settings.danger.cacheClearEstimate',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key} has Chinese in en`);
  }
  setLang(null);

  // Behaviour matches the label: the handler still runs one policy sweep
  // (`evictLocalBodies()` with no full-wipe argument), and the confirm shows
  // the planner's estimate before anything is deleted.
  const sweep = sliceBetween(settings, 'const sweepCache = () =>', 'const confirmCacheSweep =');
  assert.match(sweep, /evictLocalBodies\(\)/);
  assert.doesNotMatch(sweep, /maxBytes\s*:\s*0|full\s*:\s*true/, 'not a wipe-all sweep');
  const confirm = sliceBetween(settings, 'const confirmCacheSweep =', 'const togglePermanent');
  assert.match(confirm, /previewEvictLocalBodies\(\)/);
  assert.match(confirm, /settings\.danger\.cacheClearEstimate/);
  assert.match(confirm, /sessions:\s*estimate\.sessions/);
  assert.match(confirm, /size:\s*formatBytes\(estimate\.bytesFreed\)/);
  const previewAt = confirm.indexOf('previewEvictLocalBodies');
  const confirmAt = confirm.indexOf('confirmDanger(');
  assert.ok(previewAt >= 0 && confirmAt >= 0 && previewAt < confirmAt, 'estimate before confirm');
  // The preview is not a delete: the sweep only runs inside the confirm action.
  assert.doesNotMatch(confirm.slice(0, confirmAt), /evictLocalBodies\(/);
});

// ------------------------------------- 5. one fact, one place (版本 / 条数)
test('T761: the same fact is printed once', () => {
  // App build and the daemon's version are two different facts, so they keep
  // one row each — and each row exists once, in 服务.
  assert.equal((settings.match(/state\.hello\?\.version/g) ?? []).length, 1);
  // T1199: the About row reads the build identity through aboutFacts() (which
  // turns the committed sentinel into 未标注 / 未知) — one call, one place.
  assert.equal((settings.match(/aboutFacts\(BUILD_INFO/g) ?? []).length, 1);
  assert.equal(countTestId(settings, 'settings-daemon-version'), 1);
  assert.equal(countTestId(settings, 'settings-about-build'), 1);
  const svc = service();
  assert.match(svc, /testID="settings-daemon-version"/);
  assert.match(svc, /testID="settings-about-build"/);
  // The daemon version is not printed anywhere else on this screen.
  for (const other of [appearance(), storage(), identity()]) {
    assert.doesNotMatch(other, /state\.hello\?\.version/);
    assert.doesNotMatch(other, /settings-daemon-version/);
  }
  // 配对 是这一页唯一的配对入口，且只出现一次（口径与 tab 一致）。
  assert.equal(countTestId(settings, 'settings-pairing-row'), 1);
  assert.match(svc, /onPress=\{onOpenPairing\}/);
});
