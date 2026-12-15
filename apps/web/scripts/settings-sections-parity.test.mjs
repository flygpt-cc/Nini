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
 * T762「不碰 apps/mobile」的边界。
 *
 * ## 判据（T1009）：红的时候到底该改哪边
 *
 * 这条守卫跨目录读 `apps/mobile`，所以它红了**不等于 Web 坏了**。按这次改动分两种：
 *
 * - **什么时候该改守卫（改的是 App）**：App 合法地新增 / 调整 / 重排 `TABS` 里的段。
 *   这时同步改 `apps/web/src/lib/settingsSections.ts` 的 `SETTINGS_SECTIONS`，
 *   保持同序；如果某段在 Web 这次**刻意不做**，把它登记进下面的 `DEFERRED`
 *   （必须写清归哪张卡 / 为什么），不要留一条没有记录的差异。
 * - **什么情况是真分叉（没动 App）**：本次没改 App，但 Web 自己加了段、删了段、
 *   顺序错了，或把 `danger` 段加回来 —— 这是 Web 的 bug，改 Web 回到 App 的顺序；
 *   不要用改 `DEFERRED` 的方式把分叉藏起来。
 *
 * 解析方式很朴素（只有 `key: 'x'` 正则 + `indexOf('];')` 取块，不做 AST）：
 * 它只要求 App 的 `TABS` 与 Web 的 `SETTINGS_SECTIONS` 都用 `key: '...'` 写字面量，
 * 改了这种写法才会让守卫自己报 anchor/解析错——那时先修守卫的解析，不是删除断言。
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
      '  怎么判断改哪边：\n' +
      '  · 若本次改的是 App（新增/调整/重排了段）→ 同步改 ' +
      'apps/web/src/lib/settingsSections.ts 与 App 同序；' +
      '若这段在 Web 刻意延后，加进本文件 DEFERRED 并写清原因。\n' +
      '  · 若你没动 App，这是 Web 分叉（Web 自己加了/删了段，或顺序错了）→ ' +
      '改 Web 回到 App 的顺序，不要改 DEFERRED 掩盖分叉。',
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

test('T1009: the failure message says which side changed; the header carries the rule', () => {
  const self = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  // Only the guard (header + message), not this test's own regex lines.
  const guard = self.slice(0, self.indexOf("test('T1009"));
  // A red here must answer "do I change the App sync or the Web page?" — not
  // only print three arrays. Both cases are named in the printed message.
  assert.match(guard, /若本次改的是 App/);
  assert.match(guard, /若你没动 App/);
  assert.match(guard, /这是 Web 分叉/);
  // …and the file header is the decision doc (guard vs true fork).
  assert.match(guard, /## 判据/);
  assert.match(guard, /什么时候该改守卫/);
  assert.match(guard, /什么情况是真分叉/);
});
