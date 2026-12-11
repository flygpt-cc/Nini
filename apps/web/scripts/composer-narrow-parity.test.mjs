#!/usr/bin/env node
/**
 * 窄屏输入卡与 App 逐项对齐（T662，2026-12-12）。
 *
 *   node apps/web/scripts/composer-narrow-parity.test.mjs
 *
 * 用户要求：窄屏（≤900px）的输入卡与 App 的输入卡**逐项对齐**，只做输入区。
 * 参照物是 App 的纯几何模块 `apps/mobile/src/composer/card-layout.ts` +
 * `row-layout.ts`（`docs/brand/COMPOSER.md` 是两端共同的契约）。这里把两边的
 * **数字**放在一起断言，任何一端单独漂移都会红：
 *
 *   1. 附加按钮：窄屏 `＋` 在**输入左侧**（`.composer-actions` 摊平 +
 *      `order: -1`，DOM 节点顺序不动 ⇒ Tab 顺序不变），宽屏没有 `order` /
 *      `display: contents`（≥901px 一格不动）；
 *   2. 发送圆：窄屏**视觉 32**、命中区 **44**（视觉与 App `COMPOSER_SEND_SIZE`
 *      一致，44 = App `COMPOSER_SEND_HIT`，由透明 `::after` 撑开）；手机档不再
 *      把视觉放大到 44；
 *   3. 附加按钮 28 视觉 + 44 命中（App `COMPOSER_ATTACH_HEIGHT / _HIT`）；
 *   4. 行距 8px = App `COMPOSER_ROW_GAP`（具体数值，不是「存在」）；
 *   5. 占位符两端同一份文案（Web 走 i18n，不为了对齐把中文改成英文）；
 *   6. 卡片骨架（22 圆角 / 1px 四边 / 14·14·10 内边距）两端同一口径。
 *
 * 真实浏览器在 390×844 的实测 + 截图由 `scripts/capture-composer-narrow.mjs`
 * 复核（`npm run e2e:composer-narrow`）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');

const CSS = readFileSync(path.join(WEB_DIR, 'src', 'index.css'), 'utf8');
const COMPOSER_TSX = readFileSync(
  path.join(WEB_DIR, 'src', 'components', 'Composer.tsx'),
  'utf8',
);
const WEB_I18N = readFileSync(path.join(WEB_DIR, 'src', 'lib', 'i18n.ts'), 'utf8');
const APP_LAYOUT = readFileSync(
  path.join(REPO_ROOT, 'apps', 'mobile', 'src', 'composer', 'card-layout.ts'),
  'utf8',
);
const APP_ROW = readFileSync(
  path.join(REPO_ROOT, 'apps', 'mobile', 'src', 'composer', 'row-layout.ts'),
  'utf8',
);
const APP_I18N = readFileSync(path.join(REPO_ROOT, 'apps', 'mobile', 'src', 'i18n.ts'), 'utf8');
const DOC = readFileSync(path.join(REPO_ROOT, 'docs', 'brand', 'COMPOSER.md'), 'utf8');

const NARROW = '@media (max-width: 900px)';
const PHONE = '@media (max-width: 767px)';

const norm = (text) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\s*;\s*/g, ';')
    .trim();

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function depthAt(css, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** Body of the first `selector { … }` at/after `from` (optionally top level only). */
function ruleBody(css, selector, from = 0, { topLevel = false } = {}) {
  const re = new RegExp(`(?:^|\\n)[ \\t]*${escapeRe(selector)} \\{`, 'g');
  re.lastIndex = from;
  let match;
  while ((match = re.exec(css))) {
    if (topLevel && depthAt(css, match.index) !== 0) continue;
    const open = css.indexOf('{', match.index);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) return css.slice(open + 1, i);
      }
    }
    return null;
  }
  return null;
}

/** Every `@media (…) { … }` body, so a rule lives inside the right breakpoint. */
function mediaBodies(css, query) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(`${query} {`, from);
    if (at < 0) return out;
    const open = css.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(css.slice(open + 1, i));
          from = i;
          break;
        }
      }
    }
  }
}

/** The one ≤900 block that owns the input row (it styles `.composer-body`). */
function narrowRow() {
  const block = mediaBodies(CSS, NARROW).find((body) => ruleBody(body, '.composer-body'));
  assert.ok(block, `找不到 ${NARROW} 里的输入行规则块`);
  return block;
}

/** A numeric App constant, straight out of the pure layout module. */
function appConst(source, name) {
  const match = new RegExp(`export const ${name} = ([^;]+);`).exec(source);
  assert.ok(match, `App 侧缺少常量 ${name}`);
  const value = match[1].trim();
  const computed = /^[\d\s+*/.-]+$/.test(value) ? Function(`return (${value})`)() : NaN;
  assert.ok(Number.isFinite(computed), `${name} 不是可求值常量：${value}`);
  return computed;
}

/** `width: 32px` → 32, out of a normalised declaration block. */
function pxValue(body, property) {
  const match = new RegExp(`(?:^|;|\\s)${escapeRe(property)}: (-?[\\d.]+)px`).exec(norm(body));
  assert.ok(match, `缺 ${property} 的 px 值：${body}`);
  return Number(match[1]);
}

/* ------------------------------------------------- 1. 附加按钮：窄屏在左 */

test('1. 窄屏 `＋` 在输入左侧：动作组摊平 + order -1，DOM 顺序不动', () => {
  const block = narrowRow();
  assert.match(
    norm(ruleBody(block, '.composer-actions')),
    /display: contents/,
    '动作组必须摊平，`＋` 才能回到输入行',
  );
  assert.match(norm(ruleBody(block, '.composer-attach')), /order: -1/, '`＋` 必须排到最前');

  // 节点顺序不变（没有为窄屏复制一个按钮）：`＋` 仍在 `.composer-actions` 里，
  // 且排在发送按钮之前 ⇒ 键盘 Tab 顺序（输入 → ＋ → 发送）与宽屏一致。
  const body = COMPOSER_TSX.slice(
    COMPOSER_TSX.indexOf('className="composer-body"'),
    COMPOSER_TSX.indexOf('<ContextBar'),
  );
  const attachAt = body.indexOf('data-composer-attach="1"');
  const sendAt = body.indexOf('data-composer-send="1"');
  assert.ok(attachAt > 0 && sendAt > attachAt, '`＋` 必须仍在 DOM 里、位于发送按钮之前');
  assert.equal(
    (body.match(/data-composer-attach="1"/g) ?? []).length,
    1,
    '输入卡只能有一个附加按钮（不做断点双份）',
  );
});

test('2. 宽屏不受影响：`display: contents` / `order` 都不在 top level', () => {
  for (const selector of ['.composer-actions', '.composer-attach', '.composer .composer-send']) {
    const body = ruleBody(CSS, selector, 0, { topLevel: true });
    assert.ok(body, `找不到 ${selector} 的桌面规则`);
    assert.doesNotMatch(norm(body), /display: contents/, `${selector} 桌面不能摊平`);
    assert.doesNotMatch(norm(body), /(^|;|\s)order:/, `${selector} 桌面不能有 order`);
    assert.doesNotMatch(norm(body), /::after/, `${selector} 桌面不能挂热区伪元素`);
  }
  // 宽屏的发送圆仍是 32，圆角仍是 50%。
  const send = norm(ruleBody(CSS, '.composer .composer-send', 0, { topLevel: true }));
  assert.match(send, /width: 32px/);
  assert.match(send, /height: 32px/);
  assert.match(send, /border-radius: 50%/);
});

/* ------------------------------------------- 2. 发送圆：视觉 32 / 热区 44 */

test('3. 窄屏发送圆视觉 32 + 命中区 44（= App COMPOSER_SEND_SIZE / _HIT）', () => {
  const block = narrowRow();
  const send = norm(ruleBody(block, '.composer .composer-send'));
  assert.match(send, /width: 32px/);
  assert.match(send, /height: 32px/);
  assert.match(send, /min-width: 32px/);
  assert.match(send, /position: relative/);

  const hit = ruleBody(block, '.composer .composer-send::after');
  assert.ok(hit, '窄屏发送圆必须有 ::after 热区');
  assert.match(norm(hit), /position: absolute/);
  // 绝对 44×44 居中（不是 `inset: -6px`：伪元素的包含块是内边距盒，减掉 1px 边框
  // 只剩 30，写 -6 会得到 42）。
  assert.equal(pxValue(hit, 'width'), 44);
  assert.equal(pxValue(hit, 'height'), 44);
  assert.match(norm(hit), /transform: translate\(-50%, -50%\)/);

  // 32 视觉 + 44 命中，且都必须等于 App 的常量。
  const visual = pxValue(send, 'width');
  assert.equal(visual, appConst(APP_LAYOUT, 'COMPOSER_SEND_SIZE'), '视觉尺寸必须等于 App');
  assert.equal(pxValue(hit, 'width'), appConst(APP_LAYOUT, 'COMPOSER_SEND_HIT'), '命中区必须等于 App');
  assert.ok(pxValue(hit, 'width') >= 44, '命中区必须 ≥ 44px 触控目标');
  // 手机档的全局 `.btn { min-height: 44px }` 会把视觉撑回 44，必须显式压回。
  assert.equal(pxValue(send, 'min-height'), 32);

  // 手机档不再把视觉放大到 44（旧实现），否则 390 上又是 44 视觉。
  const phone = mediaBodies(CSS, PHONE).find((body) => ruleBody(body, '.composer'));
  assert.ok(phone, `找不到 ${PHONE} 里的 composer 规则`);
  assert.equal(
    ruleBody(phone, '.composer .composer-send'),
    null,
    '手机档不能再覆盖发送圆尺寸（≤900 那一档已接管）',
  );
});

/* --------------------------------------- 3. 附加按钮：28 视觉 / 44 热区 */

test('4. 窄屏 `＋` 28 视觉 + 44 命中区，胶囊文案下线', () => {
  const block = narrowRow();
  const attach = norm(ruleBody(block, '.composer-attach'));
  assert.match(attach, /width: 28px/);
  assert.match(attach, /height: 28px/);
  assert.match(attach, /min-width: 28px/);
  assert.match(attach, /border: 0/, '窄屏 `＋` 不再带胶囊边框');

  const hit = ruleBody(block, '.composer-attach::after');
  assert.ok(hit, '窄屏 `＋` 必须有 ::after 热区');
  assert.match(norm(hit), /inset: -8px/);
  const visual = pxValue(attach, 'height');
  const inset = Math.abs(pxValue(hit, 'inset'));
  assert.equal(visual, appConst(APP_LAYOUT, 'COMPOSER_ATTACH_HEIGHT'), '视觉高度必须等于 App');
  assert.equal(visual + inset * 2, appConst(APP_LAYOUT, 'COMPOSER_ATTACH_HIT'), '热区必须等于 App');

  // 胶囊的两段文案在窄屏下线；`＋` 的字号 / 字重对齐 App（15 / 700）。
  assert.match(
    block,
    /\.composer-attach-glyph,\s*\n\s*\.composer-attach-text \{\s*\n\s*display: none/,
    '胶囊的 `▧` 与「图片」必须在窄屏下线',
  );
  const plus = norm(ruleBody(block, '.composer-attach-plus'));
  assert.match(plus, /font-size: 15px/);
  assert.match(plus, /font-weight: 700/);
});

/* ------------------------------------------------ 4. 行距：具体的 8px */

test('5. 行距 8px（与 App COMPOSER_ROW_GAP 同一数值，不是「存在」）', () => {
  const block = narrowRow();
  const gap = pxValue(ruleBody(block, '.composer-body'), 'gap');
  assert.equal(gap, 8);
  assert.equal(gap, appConst(APP_ROW, 'COMPOSER_ROW_GAP'), 'Web 的 8px 必须等于 App 的 8pt');

  // 控件在 44 高的输入行里居中：`＋` 8 + 28 + 8 = 44，发送圆 6 + 32 + 6 = 44。
  assert.equal(pxValue(ruleBody(block, '.composer-attach'), 'margin-bottom'), 8);
  assert.equal(pxValue(ruleBody(block, '.composer .composer-send'), 'margin-bottom'), 6);
});

/* ------------------------------------------------- 5. 文案：两端同一份 */

test('6. 占位符两端同一份文案（走 i18n，不把中文改成英文）', () => {
  const webBlock = WEB_I18N.slice(
    WEB_I18N.indexOf("'composer.placeholder'"),
    WEB_I18N.indexOf("'composer.placeholder.noSession'"),
  );
  const appBlock = APP_I18N.slice(
    APP_I18N.indexOf("'mobile.chat.input'"),
    APP_I18N.indexOf("'mobile.chat.inputOffline'"),
  );
  for (const block of [webBlock, appBlock]) {
    assert.match(block, /zh: '问点什么…'/, '中文占位符必须是「问点什么…」');
    assert.match(block, /en: 'Ask anything…'/, '英文占位符必须是「Ask anything…」');
  }
  // 用户可见的 placeholder 只从 i18n 取：组件里没有写死的中文/英文句子。
  assert.match(COMPOSER_TSX, /placeholder=\{placeholder\}/);
  assert.match(COMPOSER_TSX, /t\('composer\.placeholder'\)/);
});

/* --------------------------------- 6. 卡片骨架：22 / 1px / 14·14·10 */

test('7. 卡片骨架（圆角 / 四边 1px / 内边距）与 App 同一口径', () => {
  const card = norm(ruleBody(CSS, '.composer', 0, { topLevel: true }));
  assert.match(card, /border: 1px solid var\(--border\)/);
  assert.match(card, /border-radius: var\(--dock-radius\)/);
  assert.match(
    card,
    /padding: var\(--dock-pad\) var\(--dock-pad\) var\(--dock-pad-bottom\)/,
  );

  // 三个 token = App 的三个常量（22 / 1 / 14 / 10）。
  assert.match(CSS, /--dock-radius: 22px/);
  assert.match(CSS, /--dock-pad: 14px/);
  assert.match(CSS, /--dock-pad-bottom: 10px/);
  assert.equal(appConst(APP_LAYOUT, 'COMPOSER_CARD_RADIUS'), 22);
  assert.equal(appConst(APP_LAYOUT, 'COMPOSER_CARD_BORDER'), 1);
  assert.equal(appConst(APP_LAYOUT, 'COMPOSER_CARD_PAD_TOP'), 14);
  assert.equal(appConst(APP_LAYOUT, 'COMPOSER_CARD_PAD_H'), 14);
  assert.equal(appConst(APP_LAYOUT, 'COMPOSER_CARD_PAD_BOTTOM'), 10);
});

/* ----------------------------------------- 7. 规范文档同步了实际口径 */

test('8. COMPOSER.md 的 Send button 一行与实现同一步（32 视觉 / 44 命中）', () => {
  const line = DOC.split('\n').find((row) => row.startsWith('| Send button |'));
  assert.ok(line, '规范文档缺少「Send button」这一行');
  assert.match(line, /32×32/, 'Web 窄屏不再放大视觉尺寸');
  assert.match(line, /44/, '命中区仍是 44');
  assert.doesNotMatch(line, /<768px` → 44×44|→ 44×44/, '旧的「手机放大到 44 视觉」必须删掉');
  // App 一列也按实际代码写（32 视觉 + 44 热区），不再写成 44×44。
  assert.match(line, /32|44/);
});
