#!/usr/bin/env node
/**
 * T762 — the **two ends stay aligned** guard.
 *
 *   node apps/web/scripts/settings-sections-parity.test.mjs
 *
 * T822 / T658 的教训：当时不只没人守「两端一致」，反而有测试在守「两端**不一致**」
 * （左栏三个快捷项、独立 danger 段）。这一条反着来——它直接读 App 的段清单
 * (`apps/mobile/src/screens/SettingsScreen.tsx` 的 `TABS`)，要求 Web 的
 * `SETTINGS_SECTIONS` 与它**同序**，只允许明确登记为「延后」的段缺席。
 *
 * 规则：
 *
 *   1. Web 段 = App TABS 去掉 `DEFERRED` 里登记的段（当前只有 `pairing`，
 *      归 T800：配对管理的内容另起一卡，T762 只把入口放进服务段）。
 *   2. 顺序必须一致——只看集合不看顺序，等于允许两边把段摆成不同次序。
 *   3. `pairing` 必须真的在 App 的 TABS 里（不能凭空延后一个不存在的段）。
 *   4. `danger` 不许再出现在任一端（T762 已按 App 删除该段）。
 *   5. 两端都必须有 `settings-pairing-row`（配对入口的共享落点标记）。
 *
 * 这条测试读的是 `apps/mobile` 的**源码文本**（不改它、不 import 它），所以遵守
 * T762「不碰 apps/mobile」的边界。若 T756 正在改那个文件、改完搬动了段，这条会红：
 * 那时按提示把两端一起对齐，或（真的延后）登记进 `DEFERRED`。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const webSections = path.join(webDir, 'src', 'lib', 'settingsSections.ts');
const webPage = path.join(webDir, 'src', 'components', 'SettingsPage.tsx');
const mobileScreen = path.resolve(webDir, '..', 'mobile', 'src', 'screens', 'SettingsScreen.tsx');

/**
 * Sections that are deliberately **not yet** in the Web page, with the card that
 * owns them. Keep this tiny and always named: an unexplained gap is the bug this
 * test exists to catch.
 */
const DEFERRED = {
  pairing: 'T800 — 配对管理（状态行 / 码列表 / 生成码 / 轮换密钥）；T762 只把入口放进服务段',
};

/** Pull the `key: 'x'` values out of the array that starts at `anchor`. */
function keysOf(source, anchor) {
  const start = source.indexOf(anchor);
  assert.ok(start >= 0, `anchor not found: ${anchor}`);
  const end = source.indexOf('];', start);
  assert.ok(end > start, `array not closed after: ${anchor}`);
  const block = source.slice(start, end);
  return [...block.matchAll(/key:\s*'([a-z]+)'/g)].map((match) => match[1]);
}

const webSource = readFileSync(webSections, 'utf8');
const webPageSource = readFileSync(webPage, 'utf8');
const mobileSource = readFileSync(mobileScreen, 'utf8');

test('Web SETTINGS_SECTIONS matches the App TABS (same order, minus documented deferrals)', () => {
  const webKeys = keysOf(webSource, 'export const SETTINGS_SECTIONS');
  const appKeys = keysOf(mobileSource, 'const TABS');
  assert.ok(webKeys.length > 0, 'Web produced no section keys');
  assert.ok(appKeys.length > 0, 'App produced no tab keys');

  // 3. A deferral must point at a real App section.
  for (const deferred of Object.keys(DEFERRED)) {
    assert.ok(appKeys.includes(deferred), `deferred '${deferred}' is not in App TABS`);
  }

  // 1 + 2. Same order, minus the documented deferrals.
  const expected = appKeys.filter((key) => !(key in DEFERRED));
  assert.deepEqual(
    webKeys,
    expected,
    'Web 段清单与 App TABS 分叉了。\n' +
      `  App TABS        : ${JSON.stringify(appKeys)}\n` +
      `  Web 期望(减延后): ${JSON.stringify(expected)}\n` +
      `  Web 实际        : ${JSON.stringify(webKeys)}\n` +
      '  改 apps/web/src/lib/settingsSections.ts 与 App 同序；' +
      '若某段刻意延后，把它加进本文件 DEFERRED 并写清原因。',
  );

  // 4. `danger` is retired on both ends.
  assert.ok(!webKeys.includes('danger'), 'Web must not reintroduce a danger section');
  assert.ok(!appKeys.includes('danger'), 'App has no danger section; Web must not add one');
});

test('both ends mark the pairing entry with `settings-pairing-row`', () => {
  // 5. A shared marker so a future move on one end is visible on the other.
  assert.match(webPageSource, /settings-pairing-row/, 'Web pairing entry marker missing');
  assert.match(mobileSource, /settings-pairing-row/, 'App pairing entry marker missing');
});
