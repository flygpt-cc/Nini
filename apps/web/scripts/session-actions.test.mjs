#!/usr/bin/env node
/**
 * 会话行 `⋯` 行操作菜单（2026-12-10 用户需求「操作图标统一收起变成 tooltip 下拉」）。
 *
 *   node scripts/session-actions.test.mjs
 *
 * 两段：
 *
 *   1. `src/lib/sessionActionsMenu.ts` 的纯逻辑真的跑起来（仓库没有 jsdom，
 *      所以键盘移动 / 朝上朝下这些决策必须住在纯模块里才可断言）；
 *   2. `src/components/SessionList.tsx` 的接线按源码断言钉住：行尾只剩一个
 *      `⋯`、菜单项带 title + aria-label、点击 stopPropagation 且关菜单、
 *      行为（置顶参数 / 重命名与删除弹窗的锚点）保持不变、键盘与焦点契约在场。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(import.meta.dirname, '..', 'src', 'lib', 'sessionActionsMenu.ts')],
  'nini-session-actions-',
);
const {
  MENU_GAP_PX,
  MENU_ITEM_HEIGHT,
  MENU_ITEM_HEIGHT_TOUCH,
  actionsMenuHeight,
  actionsMenuSide,
  menuKeyIntent,
  nextMenuItemIndex,
} = await build.load('sessionActionsMenu.js');

test.after(() => build.cleanup());

const SRC = path.resolve(import.meta.dirname, '..', 'src');
const list = readFileSync(path.join(SRC, 'components/SessionList.tsx'), 'utf8');
const actionsCss = readFileSync(path.join(SRC, 'styles', 'session-actions.css'), 'utf8');
const indexCss = readFileSync(path.join(SRC, 'index.css'), 'utf8');

/* ------------------------------------------------ 1. 键盘 / 方向的纯逻辑 */

test('Esc 关菜单，Tab 放手给浏览器，↑/↓ 移焦点，其余交给按钮自己', () => {
  assert.deepEqual(menuKeyIntent('Escape'), { kind: 'close' });
  assert.deepEqual(menuKeyIntent('Tab'), { kind: 'leave' });
  assert.deepEqual(menuKeyIntent('ArrowDown'), { kind: 'focus', offset: 1 });
  assert.deepEqual(menuKeyIntent('ArrowUp'), { kind: 'focus', offset: -1 });
  // Enter / Space 不拦截：菜单项是真正的 <button>，原生激活即可。
  for (const key of ['Enter', ' ', 'a', 'Home']) {
    assert.deepEqual(menuKeyIntent(key), { kind: 'none' }, `${key} 不该被菜单接管`);
  }
});

test('↑/↓ 环状移动：末尾绕回开头，开头绕回末尾', () => {
  assert.equal(nextMenuItemIndex(0, 3, 1), 1);
  assert.equal(nextMenuItemIndex(2, 3, 1), 0, '↓ 在最后一项回到第一项');
  assert.equal(nextMenuItemIndex(0, 3, -1), 2, '↑ 在第一项绕到最后一项');
  assert.equal(nextMenuItemIndex(1, 3, -1), 0);
});

test('焦点不在任何菜单项上时，↓ 落到第一项、↑ 落到最后一项', () => {
  assert.equal(nextMenuItemIndex(-1, 3, 1), 0);
  assert.equal(nextMenuItemIndex(-1, 3, -1), 2);
});

test('空菜单返回 -1（调用方据此不 focus）', () => {
  assert.equal(nextMenuItemIndex(0, 0, 1), -1);
});

test('行下方放得下就朝下，放不下就朝上（避免被滚动容器裁掉）', () => {
  const height = actionsMenuHeight();
  assert.equal(height, 3 * MENU_ITEM_HEIGHT + 10, '三项高度 + 内边距');
  assert.equal(actionsMenuHeight(true), 3 * MENU_ITEM_HEIGHT_TOUCH + 10, '触屏更高');
  assert.equal(actionsMenuSide(height + MENU_GAP_PX), 'down', '刚好放得下 ⇒ 朝下');
  assert.equal(actionsMenuSide(height + MENU_GAP_PX - 1), 'up', '差 1px ⇒ 朝上');
  assert.equal(actionsMenuSide(0), 'up');
  // 触屏的菜单更高，同一个空间可能因此翻转（方向的判断吃行高）。
  const touchHeight = actionsMenuHeight(true);
  assert.equal(actionsMenuSide(height + MENU_GAP_PX, touchHeight), 'up');
});

/* -------------------------------------------- 2. 行里只剩一个入口（源码） */

/** 菜单那一块的源码：`⋯` 按钮 + 浮层，供逐项断言用。 */
const menuRegion = (() => {
  const start = list.indexOf('className="session-action session-dots"');
  const end = list.indexOf('session-subagents-', start);
  assert.ok(start > 0 && end > start, '找得到行尾入口与后面的子代理块');
  return list.slice(start, end);
})();

test('行尾只剩一个 `⋯`：三个旧图标按钮不再渲染', () => {
  // 每行只有一个 `session-action` 按钮（旧代码是 4 个并排）。
  const rowButtons = list.match(/className="session-action[ "]/g) ?? [];
  assert.equal(rowButtons.length, 1, `行内应只有一个入口，实际 ${rowButtons.length}`);

  for (const gone of [
    'session-pin-toggle',
    'session-rename-toggle',
    'className="session-action session-delete"',
  ]) {
    assert.equal(list.includes(gone), false, `${gone} 必须收进菜单`);
  }
  // 唯一入口仍是既有测试依赖的那个 testid（e2e / 拖拽都按它取行）。
  assert.match(
    menuRegion,
    /data-testid=\{`session-actions-\$\{session\.id\}`\}/,
    '`⋯` 的 testid 不能改名',
  );
});

test('`⋯` 声明了 menu 语义：aria-haspopup / aria-expanded 跟着状态', () => {
  assert.match(menuRegion, /aria-haspopup="menu"/);
  assert.match(menuRegion, /aria-expanded=\{actionsFor === session\.id\}/);
  assert.match(menuRegion, /title=\{t\('session\.actions'\)\}/, '入口自己有 tooltip');
});

test('菜单是 role="menu"，三项都是 role="menuitem" 且带 title + aria-label', () => {
  assert.match(menuRegion, /role="menu"/);
  const items = menuRegion.match(/role="menuitem"/g) ?? [];
  assert.equal(items.length, 3, '置顶 / 重命名 / 删除');

  // 每一项都要「可见文本 + title + aria-label」：title 就是需求里的 tooltip。
  const titles = menuRegion.match(/\n\s+title=\{[\s\S]*?\}\n/g) ?? [];
  assert.ok(titles.length >= 3, '三项（加入口）都有 title');
  const labels = menuRegion.match(/aria-label=\{[\s\S]*?\}/g) ?? [];
  assert.ok(labels.length >= 4, '入口 + 三项都有 aria-label');

  // 置顶的文案与图标随状态走（置顶 / 取消置顶）。
  assert.match(menuRegion, /pinned \? t\('session\.unpin'\) : t\('session\.pin'\)/);
  assert.match(
    menuRegion,
    /role="menuitem"\s+className="session-actions-item is-danger"/,
    '删除用危险色',
  );
});

test('菜单项点击：stopPropagation + 关菜单（不触发选中会话）', () => {
  // 入口 1 次 + 三个菜单项各 1 次：所有点击都不许冒泡到行（否则会选中会话）。
  const stops = menuRegion.match(/event\.stopPropagation\(\);/g) ?? [];
  assert.equal(stops.length, 4, `入口 + 三项都要 stopPropagation，实际 ${stops.length}`);
  // 三项点完都关菜单（入口自己走 toggle）。
  const closes = menuRegion.match(/closeActions\(\);/g) ?? [];
  assert.ok(closes.length >= 3, `三个菜单项都要关菜单，实际 ${closes.length}`);
});

test('行为不变：置顶参数 / 重命名与删除的锚点仍是 `⋯`', () => {
  assert.match(menuRegion, /void setSessionPinned\(session\.id, !pinned\)/);
  assert.match(menuRegion, /openRename\(session, anchor \?\? event\.currentTarget\)/);
  assert.match(menuRegion, /openDelete\(session, anchor \?\? event\.currentTarget\)/);
  // 弹窗的锚点是入口按钮而不是马上卸载的菜单项。
  assert.match(menuRegion, /const anchor = actionsTriggerRef\.current;/);
  assert.match(list, /actionsTriggerRef\.current = trigger;/, '打开时记住入口');
});

test('键盘与焦点契约都挂在组件上', () => {
  assert.match(list, /from '\.\.\/lib\/sessionActionsMenu';/, '菜单逻辑来自纯模块');
  for (const name of [
    'actionsMenuHeight',
    'actionsMenuSide',
    'menuKeyIntent',
    'nextMenuItemIndex',
  ]) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(list), `${name} 要被组件使用`);
  }
  // Esc / ↑ / ↓ / Tab 走纯逻辑模块，不在组件里写死键名。
  assert.match(list, /const intent = menuKeyIntent\(event\.key\);/);
  assert.match(list, /nextMenuItemIndex\(current, list\.length, intent\.offset\)/);
  // Esc 用捕获阶段 + stopPropagation：只关菜单，不把抽屉一起关掉。
  assert.match(list, /event\.stopPropagation\(\);[\s\S]{0,60}closeActions\(\);/);
  assert.match(list, /window\.addEventListener\('keydown', onKeyDown, true\)/);
  // 打开后焦点落到第一项；关闭后回入口（弹窗抢走焦点时除外）。
  assert.match(list, /requestAnimationFrame\(\(\) => items\(\)\[0\]\?\.focus\(\)\)/);
  assert.match(list, /if \(!skip && stranded && trigger\?\.isConnected\) trigger\.focus\(\);/);
  // 点菜单外关闭：window 上的 pointerdown（捕获，先于行内 click）。
  assert.match(list, /window\.addEventListener\('pointerdown', onPointerDown, true\)/);
  // 菜单开着时换行 / 滚动加载 / 去 insights 都先关菜单。
  assert.match(list, /const closeActions = useCallback\(\(\) => setActionsFor\(null\), \[\]\);/);
});

/* ---------------------------------------------------- 3. 样式落点（两种形态） */

test('菜单样式在独立 css（component 自带，index.css 只放开入口）', () => {
  assert.match(list, /import '\.\.\/styles\/session-actions\.css';/);
  assert.match(actionsCss, /\.session-actions-menu \{/);
  assert.match(actionsCss, /\.session-actions-item \{/);
  assert.match(actionsCss, /var\(--err\)/, '删除是危险色');
  // index.css 里不再把唯一入口 display:none。
  assert.equal(
    /\.session-dots \{\s*display: none;/.test(indexCss),
    false,
    '`⋯` 是唯一入口，不能被 display:none 藏掉',
  );
});

/** 取出 `@media (hover: none) { … }` 的完整块（含块体），而不是只匹配块头。 */
function mediaBlock(css, header) {
  const start = css.indexOf(header);
  if (start < 0) return null;
  const open = css.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1;
    else if (css[index] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start, index + 1);
    }
  }
  return null;
}

test('T1176 触屏媒体查询块体里必须有真正的声明（清空块体必须变红）', () => {
  // 旧断言只匹配 `@media (hover: none) {` 块头：把块体删空测试照样绿（T1118 同病）。
  // 现在取完整块，断言触屏菜单的三条关键声明都在块体里。
  const block = mediaBlock(actionsCss, '@media (hover: none) {');
  assert.ok(block, '触屏媒体查询块必须存在且有闭合的块体');
  const body = block.slice(block.indexOf('{') + 1, -1).trim();
  assert.ok(body.length > 0, '块体不能为空');
  assert.match(body, /\.session-actions-menu\s*\{[^}]*min-width:\s*176px;/, '触屏菜单加宽');
  assert.match(body, /\.session-actions-item\s*\{[^}]*min-height:\s*44px;/, '触屏菜单项 44px');
  assert.match(body, /\.session-actions-glyph\s*\{[^}]*font-size:\s*15px;/, '触屏字号放大');
});
