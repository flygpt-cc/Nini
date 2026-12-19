#!/usr/bin/env node
/**
 * Phone Settings mirrors the web/desktop dialog — same sections, same routes.
 *
 *   node scripts/settings-screen.test.mjs
 *
 * 用户要求（2026-12-10）：「多端设置功能要统一，现在APP都没有这些功能」。手机端
 * 必须能在同一处改外观、MCP 连接器、opencode 导入、身份文件和服务，而不是只有
 * 主题/语言；入口在会话页（手机）与侧栏（iPad）。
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-settings-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// `src/format/time.ts` imports `../i18n`, so compile both exactly like the app
// does (same seam as `scripts/lang.test.mjs`) instead of re-implementing it.
execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/i18n.ts'),
    path.join(appRoot, 'src/format/time.ts'),
    path.join(appRoot, 'src/settings/identity-guard.ts'),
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
const { formatElapsed } = await import(
  pathToFileURL(path.join(outDir, 'format', 'time.js')).href
);
const {
  identityAfterSaveResult,
  identityLeaveOutcome,
  identitySavedContent,
  identitySwitchTarget,
  identityTabTarget,
  isIdentityDirty,
} = await import(pathToFileURL(path.join(outDir, 'settings', 'identity-guard.js')).href);

const settings = readFileSync(path.resolve(here, '../src/screens/SettingsScreen.tsx'), 'utf8');
const app = readFileSync(path.resolve(here, '../App.tsx'), 'utf8');
const sidebar = readFileSync(path.resolve(here, '../src/components/SessionsSidebar.tsx'), 'utf8');
const phone = readFileSync(path.resolve(here, '../src/screens/SessionsScreen.tsx'), 'utf8');
const chat = readFileSync(path.resolve(here, '../src/screens/ChatScreen.tsx'), 'utf8');
const bar = readFileSync(path.resolve(here, '../src/components/ConnectionBar.tsx'), 'utf8');

test('the six sections match the web dialog (存储 split out by T761)', () => {
  // T761: `storage` is the one key T761 added — 本地保留期 / 本地容量 were under
  // 外观 and moved here. The five original keys are unchanged.
  for (const tab of [
    "'appearance'",
    "'storage'",
    "'connectors'",
    "'import'",
    "'identity'",
    "'service'",
  ]) {
    assert.ok(settings.includes(tab), `missing tab ${tab}`);
  }
  for (const route of [
    '/api/mcp/servers',
    '/api/mcp/config',
    '/api/import/opencode',
    '/api/identity',
    '/api/service/restart',
  ]) {
    assert.ok(settings.includes(route), `missing route ${route}`);
  }
});

test('appearance uses the same theme + language choices', () => {
  assert.match(settings, /setPref\(/);
  assert.match(settings, /setLangChoice\(/);
  assert.match(settings, /'system', 'zh', 'en'/);
});

test('one settings entry, in the top navigation bar', () => {
  assert.match(app, /name: 'settings'/);
  assert.match(app, /setScreen\(settingsReturn\)/);
  // 设置只出现在顶部导航（ConnectionBar），不放进页面的主功能区。
  assert.match(bar, /onPressSettings/);
  assert.match(bar, /testID="topbar-settings"/);
  assert.match(app, /onPressSettings=\{openSettings\}/);
  assert.doesNotMatch(chat, /onOpenSettings/);
  assert.doesNotMatch(phone, /onOpenSettings/);
  assert.doesNotMatch(sidebar, /onOpenSettings/);
});

// ---------------------------------------------------- import "last run" copy
// P3 (QA 2026-12-10): the panel printed the raw ISO microsecond string
// `2026-12-04T14:25:23.993499+00:00`; it must read as 刚刚 / N 分钟前 / …
test('last import renders as elapsed time, through copy keys', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const iso = (offsetSeconds) => new Date(now - offsetSeconds * 1000).toISOString();

  setLang('zh');
  assert.equal(formatElapsed(iso(10), now), '刚刚');
  assert.equal(formatElapsed(iso(59), now), '刚刚');
  assert.equal(formatElapsed(iso(60), now), '1 分钟前');
  assert.equal(formatElapsed(iso(45 * 60), now), '45 分钟前');
  assert.equal(formatElapsed(iso(3600), now), '1 小时前');
  // 14:25 UTC is 22:25 in Asia/Shanghai on the same day: still "hours ago",
  // never the bare clock (that was the whole bug).
  assert.equal(formatElapsed(iso(6 * 3600), now), '6 小时前');
  assert.equal(formatElapsed(iso(23.9 * 3600), now), '23 小时前');
  assert.equal(formatElapsed(iso(3 * 86400), now), '3 天前');
  assert.equal(formatElapsed(iso(7 * 86400), now), '7 天前');

  setLang('en');
  assert.equal(formatElapsed(iso(30), now), 'just now');
  assert.equal(formatElapsed(iso(5 * 60), now), '5 min ago');
  assert.equal(formatElapsed(iso(3 * 3600), now), '3 h ago');
  assert.equal(formatElapsed(iso(2 * 86400), now), '2 d ago');
  setLang(null);

  // Older than a week: a local date, no "天前" and no raw ISO string.
  setLang('zh');
  const old = formatElapsed('2026-11-04T14:25:23.993499+00:00', now);
  assert.doesNotMatch(old, /T14:25|\+00:00|:\d\d\.\d+/);
  assert.match(old, /2026/);
  setLang(null);

  // A missing / unparseable value degrades to "—" and never throws.
  for (const bad of [null, undefined, '', 'not-a-date', '2026-13-45T99:99:99Z']) {
    assert.equal(formatElapsed(bad, now), '—', `expected — for ${String(bad)}`);
  }

  // The screen uses the copy key + the formatter, not `?? '—'` on the raw field.
  assert.match(settings, /formatElapsed\(/);
  assert.match(settings, /settings\.import\.last/);
  assert.doesNotMatch(settings, /status\?\.last_run_at \?\?/);
});

// ------------------------------------------------- confirm dialogs have copy
test('restart / disconnect confirmations explain the consequences', () => {
  // T761: every destructive / low-frequency action goes through **one** helper,
  // so there is exactly one Alert.alert in the screen — with a body, always
  // destructive-styled. ("确定吗？" is not a consequence.)
  const alerts = settings.match(/Alert\.alert\(/g) ?? [];
  assert.equal(alerts.length, 1, 'expected one shared Alert.alert helper');
  assert.match(settings, /const confirmDanger = useCallback\(/);
  assert.match(settings, /style: 'destructive'/);
  assert.doesNotMatch(settings, /Alert\.alert\([^,]+,\s*''/);
  assert.match(settings, /settings\.service\.restartMessage/);
  assert.match(settings, /settings\.service\.disconnectMessage/);

  setLang('zh');
  assert.match(t('settings.service.restartMessage'), /中断/);
  assert.match(t('settings.service.disconnectMessage'), /断开/);
  setLang('en');
  assert.match(t('settings.service.restartMessage'), /interrupted/);
  assert.match(t('settings.service.disconnectMessage'), /disconnected/);
  setLang(null);
});

// --------------------------------------------- settings stays reachable-only
test('no unreachable "not connected" branch is left in Settings', () => {
  // Reachability: the only entry is `ConnectionBar`, rendered only when the
  // screen is not `connect`; `config === null` is forced back to the connect
  // screen. So `!api` inside the body is dead UI and must not come back
  // without an entry that makes it reachable (QA 2026-12-10, P3).
  // 2026-12-11: the bar is gated by `chrome` (= connected && showsAppChrome),
  // which is `false` on the connect screen too — 设置 页本身现在是整屏详情页,
  // 它的入口搬到了详情页自己的 header，见 scripts/nav-chrome.test.mjs。
  assert.match(app, /const connected = screen\.name !== 'connect'/);
  assert.match(app, /const chrome = connected && showsAppChrome\(tab, screen\.name, showSidebar\)/);
  assert.match(app, /chrome \? \(\s*<ConnectionBar/);
  assert.match(app, /if \(config === null && !switchingRef\.current\) setScreen\(\{ name: 'connect' \}\)/);
  assert.doesNotMatch(settings, /\{!api \?/);
  assert.doesNotMatch(settings, /<Text style=\{styles\.muted\}>\{t\('settings\.notConnected'\)\}/);
  // The guard itself stays: a request with no transport becomes a notice.
  assert.match(settings, /if \(!api\) throw new Error\(t\('settings\.notConnected'\)\)/);
});

// ------------------------------------- every section visible without scrolling
test('the section strip wraps instead of hiding Service off-screen', () => {
  // English labels need 456pt in one row; a horizontal ScrollView silently
  // clipped `Service` on a 390pt phone (QA 2026-12-10, P3).
  assert.doesNotMatch(settings, /^\s*horizontal$/m);
  assert.match(settings, /flexWrap: 'wrap'/);
  assert.match(settings, /testID="settings-tabs"/);
  // The strip keeps `flexGrow: 0` so it cannot eat the body's height again (P1).
  assert.match(settings, /tabsBar: \{ flexGrow: 0, flexShrink: 0/);
  assert.doesNotMatch(settings, /tabsBar: \{[^}]*height: 42/);
});

// ------------------------------------------------ T761: no left rail
test('T761: no left rail — content owns the full width', () => {
  // The rail drew 主题 / 语言 a second time and ate 96pt of a 390pt phone; the
  // long 说明 wrapped to three lines because of it. Both are gone.
  assert.doesNotMatch(settings, /testID="settings-rail"/);
  assert.doesNotMatch(settings, /settings-quick-/);
  assert.match(settings, /content: \{ flex: 1, minWidth: 0 \}/);
  // The section strip is the only navigation left in the page.
  assert.match(settings, /testID="settings-tabs"/);
});

test('T761: 配对 is one row in 服务 and reuses the address book', () => {
  // 配对 used to exist ONLY as a rail card while the tabs had no pairing entry
  // (the 3-vs-5 mismatch). It is now a row inside 服务, wired to the same flow.
  assert.match(settings, /testID="settings-pairing-row"/);
  assert.match(settings, /onPress=\{onOpenPairing\}/);
  assert.match(app, /onOpenPairing=\{\(\) => openDetails\('addressbook'\)\}/);
  // 主题 / 语言 are plain chips (pick one), not tap-to-cycle cards.
  assert.match(settings, /setPref\(option\.pref\)/);
  assert.match(settings, /setLangChoice\(choice\)/);
  assert.doesNotMatch(settings, /nextPref|nextLang/);
});

test('T658: the top bar no longer duplicates the theme shortcut', () => {
  assert.doesNotMatch(bar, /onPressTheme/);
  assert.doesNotMatch(bar, /testID="theme-button"/);
  assert.doesNotMatch(app, /onPressTheme=/);
  // The one navigation entry (⚙) stays.
  assert.match(bar, /testID="topbar-settings"/);
});

test('T658: shared settings keys exist in Chinese and English', () => {
  for (const key of [
    'settings.back',
    'settings.subtitle',
    'settings.railAria',
    'settings.quick.pairing',
    'settings.quick.language',
    'settings.quick.theme',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
  }
  // T1010 (T1253) removed the web console's dead quick-card keys; the phone
  // still uses the pairing quick row, so these are mobile-owned keys now and
  // the web console must not grow them back as dead parity copies.
  const webI18n = readFileSync(
    path.resolve(repoRoot, 'apps/web/src/lib/i18n.ts'),
    'utf8',
  );
  for (const key of ['settings.quick.pairing', 'settings.quick.language', 'settings.quick.theme']) {
    assert.equal(webI18n.includes(`'${key}':`), false, `web must not re-add dead key ${key}`);
  }
});

// ------------------------------------------- T665: 本地保留期 on the phone
/**
 * The retention row lives in 外观, after 主题 and 语言, and it follows the same
 * product rule as the Web dialog: `permanent` or 3..N months, and **anything
 * below 3 is refused rather than rounded up**.
 *
 * How "a rejected value is never persisted" is proven here: there is no RN
 * renderer in this node test, so the screen cannot be mounted. Two halves, both
 * asserted, and each in the place it belongs:
 *
 *   1. **the screen** (`applyRetention`, sliced out of the source below) — the
 *      `!parsed.ok` branch is *before* the `saveMobileRetentionSetting` call and
 *      `return`s, and that branch contains no write of any kind. The save is
 *      therefore unreachable for a rejected value.
 *   2. **the module** (`parseRetentionSetting` / `saveRetentionSetting`) — the
 *      runtime proof that a below-floor value writes nothing lives in
 *      `scripts/retention-mobile.test.mjs` (`writes === 0`), which is asserted
 *      below to be part of `npm test`, so the two halves always run together.
 */
function functionBody(source, name) {
  const start = source.indexOf(`const ${name} = useCallback(`);
  assert.ok(start >= 0, `missing ${name}`);
  const open = source.indexOf('{', start + `const ${name} = useCallback(`.length);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

test('T665: 主题 → 语言 in 外观; 本地保留期 + 本地容量 in 存储 (T761)', () => {
  const appearance = settings.slice(
    settings.indexOf("{tab === 'appearance' ?"),
    settings.indexOf("{tab === 'storage' ?"),
  );
  assert.ok(appearance.length > 0, 'the appearance section must be found');
  const themeAt = appearance.indexOf('settings.appearance.theme');
  const langAt = appearance.indexOf('settings.appearance.language');
  assert.ok(themeAt >= 0 && langAt >= 0, 'the two rows must be present');
  assert.ok(themeAt < langAt, '主题 comes first');
  // T761: 外观 only holds 主题 / 语言 — storage settings moved out.
  assert.doesNotMatch(appearance, /settings\.localRetention/);
  assert.doesNotMatch(appearance, /settings\.localCache/);

  // The retention control (with its T665 rules) lives in 存储 now.
  const storage = settings.slice(
    settings.indexOf("{tab === 'storage' ?"),
    settings.indexOf("{tab === 'connectors' ?"),
  );
  assert.ok(storage.length > 0, 'the storage section must be found');
  assert.ok(
    storage.indexOf('settings.localRetention.title') < storage.indexOf('settings.localCache.title'),
    '本地容量 comes after 本地保留期',
  );

  // The two controls the QA screenshots point at.
  assert.match(storage, /testID="settings-retention-months"/);
  assert.match(storage, /testID="settings-retention-permanent"/);
  assert.match(storage, /keyboardType="number-pad"/);
  assert.match(storage, /maxLength=\{3\}/);
  // 永久保留 disables the number box **without discarding the draft**.
  assert.match(storage, /editable=\{retention\.value !== RETENTION_PERMANENT\}/);
  assert.match(storage, /accessibilityState=\{\{ selected: retention\.value === RETENTION_PERMANENT \}\}/);
  // The explanations are shipped, not implied: a one-line summary plus the long
  // text behind the ⓘ (T761).
  assert.match(storage, /settings\.storage\.retentionHint/);
  assert.match(storage, /settings\.localRetention\.hint/);
  assert.match(storage, /settings\.localRetention\.permanentHint/);
  assert.match(storage, /settings\.localRetention\.invalidFallback/);
  assert.match(storage, /settings\.localRetention\.monthsUnit/);
});

test('T665: a below-floor value is refused and NOTHING is written', () => {
  const body = functionBody(settings, 'applyRetention');
  const rejectAt = body.indexOf('if (!parsed.ok)');
  const saveAt = body.indexOf('saveMobileRetentionSetting(');
  const evictAt = body.indexOf('evictLocalBodies(');
  assert.ok(rejectAt >= 0, 'applyRetention must check the parse result');
  assert.ok(saveAt >= 0, 'applyRetention must persist an accepted value');
  assert.ok(evictAt >= 0, 'applyRetention must apply the new number immediately');
  assert.ok(rejectAt < saveAt, 'the floor check must come BEFORE the write');
  assert.ok(saveAt < evictAt, 'save first, then sweep');

  // The reject branch: names the floor, returns, and writes nothing.
  const branch = body.slice(rejectAt, saveAt);
  assert.match(branch, /settings\.localRetention\.belowMin/);
  assert.match(branch, /min: parsed\.minimum/);
  assert.match(branch, /setNotice\(\{\s*ok: false/, 'a reject is an error notice');
  assert.match(branch, /\breturn;/, 'the reject branch must return before the save');
  assert.doesNotMatch(branch, /save|setItem|AsyncStorage|evictLocalBodies/, 'no write in the reject branch');

  // An accepted value always goes through the parse's own retention value.
  assert.match(body, /saveMobileRetentionSetting\(parsed\.retention\)/);
  assert.match(body, /evictLocalBodies\(parsed\.retention\)/);
  // `permanent` keeps the previous draft so toggling off restores the number.
  assert.match(body, /parsed\.retention === RETENTION_PERMANENT\s*\n?\s*\? current\.draft/);
});

test('T665: the sweep is wired through the store, not called on the layer directly', () => {
  const store = readFileSync(
    path.resolve(here, '../src/store/StoreProvider.tsx'),
    'utf8',
  );
  // The screen asks the store; it never reaches into `localRef` / boot itself.
  // T801 added `capabilities` + `actorRole` to the same destructure (pairing tab).
  assert.match(
    settings,
    /const \{ api, state, disconnect, evictLocalBodies, capabilities, actorRole \} = useStore\(\)/,
  );
  assert.doesNotMatch(settings, /from '\.\.\/local\/boot'/);
  // Interface + implementation + memo (a value the provider forgets to return
  // is `undefined` at the call site, which tsc catches — but not a stale one).
  assert.match(store, /evictLocalBodies\(retention\?: RetentionValue \| null\): Promise<MobileRetentionReport \| null>;/);
  assert.match(store, /const evictLocalBodies = useCallback\(async \(retention\?: RetentionValue \| null\) => \{/);
  assert.match(store, /local\.evictBodies\(\{ retention: retention \?\? null \}\)/);
  assert.ok(store.includes('      evictLocalBodies,\n      api,\n    }),'), 'missing from the memo value');
  assert.ok(store.includes('      evictLocalBodies,\n      api,\n    ],'), 'missing from the memo deps');
  // No runtime (the encrypted store refused to open) ⇒ `null`, never a throw.
  assert.match(store, /if \(!local\) return null;/);
});

test('T665: the retention copy exists in both languages, and the module is tested', () => {
  for (const key of [
    'settings.localRetention.title',
    'settings.localRetention.hint',
    'settings.localRetention.monthsUnit',
    'settings.localRetention.permanent',
    'settings.localRetention.permanentHint',
    'settings.localRetention.belowMin',
    'settings.localRetention.invalidFallback',
    'settings.localRetention.saved',
    'settings.localRetention.evicted',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
    // English must not leak Chinese (QA rule for every new key).
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key} has Chinese in en`);
  }

  // The two placeholders the evicted line renders.
  setLang('zh');
  assert.match(t('settings.localRetention.evicted', { sessions: 2, size: '1.5 MiB' }), /2 个会话/);
  assert.match(t('settings.localRetention.evicted', { sessions: 2, size: '1.5 MiB' }), /1\.5 MiB/);
  assert.match(t('settings.localRetention.belowMin', { min: 3 }), /3 个月/);
  setLang('en');
  assert.match(t('settings.localRetention.belowMin', { min: 3 }), /3 months/);
  assert.match(t('settings.localRetention.evicted', { sessions: 2, size: '1.5 MiB' }), /2 sessions/);
  setLang(null);

  // Both halves of the reject proof run in `npm test`.
  const pkg = readFileSync(path.resolve(here, '../package.json'), 'utf8');
  assert.match(pkg, /node scripts\/retention-mobile\.test\.mjs/);
  assert.match(pkg, /node scripts\/settings-screen\.test\.mjs/);
});

test('T777: the cache preview is wired through the store, same seam as the sweep', () => {
  const store = readFileSync(
    path.resolve(here, '../src/store/StoreProvider.tsx'),
    'utf8',
  );
  const boot = readFileSync(path.resolve(here, '../src/local/boot.ts'), 'utf8');
  assert.match(settings, /const \{ previewEvictLocalBodies \} = useStore\(\)/);
  assert.match(
    store,
    /previewEvictLocalBodies\(retention\?: RetentionValue \| null\): Promise<MobileRetentionPreview \| null>;/,
  );
  assert.match(
    store,
    /const previewEvictLocalBodies = useCallback\(async \(retention\?: RetentionValue \| null\) => \{/,
  );
  assert.match(store, /local\.previewEvictBodies\(\{ retention: retention \?\? null \}\)/);
  assert.ok(
    store.includes('      previewEvictLocalBodies,\n      evictLocalBodies,\n      api,\n    }),'),
    'missing preview from the memo value',
  );
  assert.ok(
    store.includes('      previewEvictLocalBodies,\n      evictLocalBodies,\n      api,\n    ],'),
    'missing preview from the memo deps',
  );
  assert.match(boot, /previewEvictBodies\(options\?: \{/);
  assert.match(boot, /previewMobileRetention\(/);
  assert.match(boot, /async previewEvictBodies\(sweepOptions = \{\}\) \{/);
});

// ------------------------------------- T779: identity dirty guard (dirty state)
test('T779: dirty 判定与离开决策（纯函数：改内容/放弃/保存/未改动）', () => {
  const files = { 'SOUL.md': 'soul-a', 'USER.md': 'user-a' };
  assert.equal(identitySavedContent(files, 'SOUL.md'), 'soul-a');
  assert.equal(identitySavedContent(files, 'NOPE.md'), '');
  assert.equal(isIdentityDirty('soul-a', files, 'SOUL.md'), false);
  assert.equal(isIdentityDirty('soul-b', files, 'SOUL.md'), true);
  assert.equal(isIdentityDirty('  ', files, 'NOPE.md'), true);

  // Tab switch: dirty on identity → confirm; clean → switch without prompt;
  // same tab / other tabs never prompt.
  assert.deepEqual(
    identityTabTarget({ currentTab: 'identity', nextTab: 'storage', dirty: true }),
    { kind: 'confirm', tab: 'storage' },
  );
  assert.deepEqual(
    identityTabTarget({ currentTab: 'identity', nextTab: 'storage', dirty: false }),
    { kind: 'switch', tab: 'storage' },
  );
  assert.deepEqual(
    identityTabTarget({ currentTab: 'identity', nextTab: 'identity', dirty: true }),
    { kind: 'stay' },
  );
  assert.deepEqual(
    identityTabTarget({ currentTab: 'appearance', nextTab: 'storage', dirty: true }),
    { kind: 'switch', tab: 'storage' },
  );

  // File chip switch: dirty → confirm; clean → switch and load that file; same
  // file → stay (never discards).
  assert.deepEqual(
    identitySwitchTarget({ files, currentFile: 'SOUL.md', nextFile: 'USER.md', draft: 'soul-b' }),
    { kind: 'confirm', file: 'USER.md' },
  );
  assert.deepEqual(
    identitySwitchTarget({ files, currentFile: 'SOUL.md', nextFile: 'USER.md', draft: 'soul-a' }),
    { kind: 'switch', file: 'USER.md', draft: 'user-a' },
  );
  assert.deepEqual(
    identitySwitchTarget({ files, currentFile: 'SOUL.md', nextFile: 'SOUL.md', draft: 'soul-b' }),
    { kind: 'stay' },
  );

  // Choices: save waits for the PUT; discard rolls back and leaves; cancel keeps
  // the dirty draft and stays.
  assert.deepEqual(identityLeaveOutcome('save'), { save: true, leave: false, draft: 'keep' });
  assert.deepEqual(identityLeaveOutcome('discard'), {
    save: false,
    leave: true,
    draft: 'rollback',
  });
  assert.deepEqual(identityLeaveOutcome('cancel'), {
    save: false,
    leave: false,
    draft: 'keep',
  });

  // Save success clears dirty and stores the draft; failure keeps both so the
  // user can retry without retyping.
  const ok = identityAfterSaveResult({ files, file: 'SOUL.md', draft: 'soul-b', ok: true });
  assert.equal(ok.files['SOUL.md'], 'soul-b');
  assert.equal(ok.dirty, false);
  const failed = identityAfterSaveResult({ files, file: 'SOUL.md', draft: 'soul-b', ok: false });
  assert.equal(failed.files['SOUL.md'], 'soul-a');
  assert.equal(failed.draft, 'soul-b');
  assert.equal(failed.dirty, true);
});

test('T779: 接线——切 tab / 返回 / 换文件都拦，三选一弹窗走同一个 Alert', () => {
  for (const key of [
    'settings.identity.unsavedTitle',
    'settings.identity.unsavedMessage',
    'settings.identity.saveAndLeave',
    'settings.identity.discard',
  ]) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key} has Chinese in en`);
  }
  setLang('zh');
  assert.match(t('settings.identity.unsavedMessage', { file: 'SOUL.md' }), /SOUL\.md/);
  assert.match(t('settings.identity.unsavedMessage', { file: 'SOUL.md' }), /未保存/);
  setLang('en');
  assert.match(t('settings.identity.unsavedMessage', { file: 'SOUL.md' }), /unsaved/);
  assert.match(t('settings.identity.unsavedMessage', { file: 'SOUL.md' }), /SOUL\.md/);
  setLang(null);

  // Dirty is derived from the saved server copy, not a separate boolean that can drift.
  assert.match(
    settings,
    /const identityDirty = isIdentityDirty\(identityDraft, identityFiles, identityFile\);/,
  );
  // Tabs, header back and file chips all go through the guard.
  assert.match(settings, /onPress=\{\(\) => selectTab\(item\.key\)\}/);
  assert.match(settings, /onPress=\{\(\) => requestIdentityLeave\(\{ kind: 'back' \}\)\}/);
  assert.match(settings, /const selectTab = \(next: Tab\) => \{/);
  assert.match(
    settings,
    /identityTabTarget\(\{ currentTab: tab, nextTab: next, dirty: identityDirty \}\)/,
  );
  assert.match(settings, /const selectIdentityFile = \(next: string\) => \{/);
  assert.match(settings, /identitySwitchTarget\(\{/);
  assert.match(settings, /onPress=\{\(\) => selectIdentityFile\(file\)\}/);
  assert.match(settings, /requestIdentityLeave\(\{ kind: 'tab', tab: target\.tab \}\)/);
  assert.match(settings, /requestIdentityLeave\(\{ kind: 'file', file: target\.file \}\)/);
  // Clean switch is immediate; only `identityDirty` opens the prompt.
  assert.match(settings, /if \(identityDirty\) \{\s*promptIdentityLeave\(intent\);\s*return;\s*\}/);

  // The prompt reuses the single Alert helper with three choices (保存 / 放弃 / 取消).
  const promptAt = settings.indexOf('const promptIdentityLeave =');
  assert.ok(promptAt > 0, 'missing promptIdentityLeave');
  const prompt = settings.slice(promptAt, settings.indexOf('const requestIdentityLeave =', promptAt));
  assert.ok(prompt.length > 0, 'missing requestIdentityLeave after promptIdentityLeave');
  assert.match(prompt, /settings\.identity\.unsavedTitle/);
  assert.match(prompt, /settings\.identity\.unsavedMessage/);
  assert.match(prompt, /settings\.identity\.saveAndLeave/);
  assert.match(prompt, /settings\.identity\.discard/);
  assert.match(prompt, /choose\('save'\)/);
  assert.match(prompt, /choose\('discard'\)/);
  assert.match(prompt, /choose\('cancel'\)/);
  assert.match(prompt, /buttons: \[/);
  assert.match(prompt, /if \(outcome\.draft === 'rollback'\)/);
  assert.match(prompt, /setIdentityDraft\(identitySavedContent\(identityFiles, identityFile\)\)/);
  assert.match(prompt, /if \(outcome\.save\)/);
  assert.match(prompt, /void saveIdentity\(\)\.then\(\(ok\) => \{\s*if \(ok\) applyIdentityLeave\(intent\);/);

  // Save only reports success after the PUT *and* the reload: a failed save
  // leaves `saved` false, the notice shows `run`'s readable error, and the
  // draft is not rolled back.
  const saveAt = settings.indexOf('const saveIdentity =');
  assert.ok(saveAt > 0);
  const save = settings.slice(saveAt, settings.indexOf('const clearIdentity =', saveAt));
  assert.match(
    save,
    /await request\('PUT', '\/api\/identity', \{ file: identityFile, content: identityDraft \}\)/,
  );
  assert.match(save, /await loadIdentity\(\)/);
  assert.match(save, /saved = true/);
  assert.match(save, /return saved;/);
  assert.doesNotMatch(save, /setIdentityDraft\(/);
  // The single Alert.alert rule is preserved (one literal, inside confirmDanger).
  assert.equal((settings.match(/Alert\.alert\(/g) ?? []).length, 1);
});

// ------------------------------------------------- T1331 host code wiring
test('T1331: SettingsScreen requests host:true only when actor_role is host', () => {
  const createCodeStart = settings.indexOf('const createCode =');
  const createPairQrStart = settings.indexOf('const createPairQr =');
  const revokeCodeStart = settings.indexOf('const revokeCode =');
  assert.ok(createCodeStart >= 0, 'createCode missing');
  assert.ok(createPairQrStart > createCodeStart, 'createPairQr missing');
  assert.ok(revokeCodeStart > createPairQrStart, 'revokeCode missing');
  const createCodeBody = settings.slice(createCodeStart, createPairQrStart);
  const createPairQrBody = settings.slice(createPairQrStart, revokeCodeStart);

  // The general roster code: `pairCodeRequest(actorRole === 'host')`.
  assert.match(
    createCodeBody,
    /request\(\s*'POST',\s*'\/api\/relay\/pair',\s*pairCodeRequest\(actorRole === 'host'\)\s*,?\s*\)/,
  );
  // The QR card: `shownCodeRequest(actorRole === 'host')`.
  assert.match(
    createPairQrBody,
    /request\(\s*'POST',\s*'\/api\/relay\/pair',\s*shownCodeRequest\(actorRole === 'host'\)\s*,?\s*\)/,
  );
  // Never a literal host:true in code — the helpers decide from actor_role.
  // (Strip comments first: the explanatory comments quote `host: true`.)
  const codeOnly = (source) =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const createCodeCode = codeOnly(createCodeBody);
  const createPairQrCode = codeOnly(createPairQrBody);
  assert.doesNotMatch(createCodeCode, /host:\s*true/);
  assert.doesNotMatch(createPairQrCode, /host:\s*true/);
  assert.doesNotMatch(createCodeCode, /\{\s*host\s*\}/);
  // `actorRole` is the /api/info snapshot the pairing gate already reads.
  assert.match(settings, /const pairingAllowed = canManagePairings\(capabilities, actorRole\)/);
  // The old unconditional SHOWN_CODE_REQUEST spread is gone.
  assert.equal(settings.includes('...SHOWN_CODE_REQUEST'), false);
});
