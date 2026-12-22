#!/usr/bin/env node
/**
 * T1368 — 桌面端右键快捷操作（会话列表行 / 对话消息）。
 *
 *   node scripts/context-menu.test.mjs
 *
 * 用户原话：「桌面端右键应该是快捷操作（比如列表右键是置顶、删除、重命名等），
 * 对话右键是收藏、分享、复制等」。
 *
 * 两段：
 *   1. `src/lib/contextMenu.ts` 的纯逻辑真的跑起来：菜单高度、指针处打开、
 *      右/下边缘翻转、翻转后夹紧、小视口不出屏；
 *   2. 接线按源码钉住：SessionList 行 `onContextMenu` 拦住原生菜单并复用
 *      pin/rename/delete + rowCanPin/rowCanRename 且与 `⋯` 菜单互斥；ChatView
 *      行 `onContextMenu` 复用 copyWithFeedback / toggleFavorite / useMessageShare，
 *      且不破坏 msg-share / CopyButton / MessageTurnActions；CSS 与 i18n zh/en 齐全。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');

const build = await compileForNode([path.join(SRC, 'lib', 'contextMenu.ts')], 'nini-context-menu-');
const {
  CONTEXT_MENU_CHROME_PX,
  CONTEXT_MENU_DEFAULT_WIDTH,
  CONTEXT_MENU_EDGE_MARGIN,
  CONTEXT_MENU_ITEM_HEIGHT,
  CONTEXT_MENU_ITEM_HEIGHT_TOUCH,
  contextMenuHeight,
  contextMenuPosition,
} = await build.load('contextMenu.js');

test.after(() => build.cleanup());

const read = (...parts) => readFileSync(path.join(SRC, ...parts), 'utf8');
const contextMenuTsx = read('components', 'ContextMenu.tsx');
const contextMenuCss = read('styles', 'context-menu.css');
const sessionList = read('components', 'SessionList.tsx');
const chatView = read('components', 'ChatView.tsx');
const pkg = JSON.parse(readFileSync(path.resolve(here, '..', 'package.json'), 'utf8'));

/* ------------------------------------------------ 1. 定位 / 夹紧 / 翻转纯逻辑 */

test('菜单高度按项数 × 行高 + 内边距（桌面 34 / 触屏 44）', () => {
  assert.equal(contextMenuHeight(0), CONTEXT_MENU_CHROME_PX);
  assert.equal(
    contextMenuHeight(3),
    3 * CONTEXT_MENU_ITEM_HEIGHT + CONTEXT_MENU_CHROME_PX,
    '三项高度 + 内边距',
  );
  assert.equal(
    contextMenuHeight(3, true),
    3 * CONTEXT_MENU_ITEM_HEIGHT_TOUCH + CONTEXT_MENU_CHROME_PX,
    '触屏更高',
  );
});

test('指针处空间足够：向右向下打开，左边/顶边就是指针坐标', () => {
  const pos = contextMenuPosition({
    x: 120,
    y: 90,
    width: CONTEXT_MENU_DEFAULT_WIDTH,
    height: 150,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.deepEqual(pos, { left: 120, top: 90, side: 'right', vertical: 'below' });
});

test('右边缘溢出：翻转到指针左侧，且不超出视口', () => {
  const width = CONTEXT_MENU_DEFAULT_WIDTH;
  const pos = contextMenuPosition({
    x: 900,
    y: 100,
    width,
    height: 150,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.equal(pos.side, 'left', '右边放不下 ⇒ 翻到左边');
  assert.equal(pos.left, 900 - width, '贴着指针左侧');
  assert.ok(pos.left >= CONTEXT_MENU_EDGE_MARGIN);
  assert.ok(pos.left + width <= 1000 - CONTEXT_MENU_EDGE_MARGIN, '右边界不溢出');
  assert.equal(pos.vertical, 'below');
});

test('下边缘溢出：翻转到指针上方，且不超出视口', () => {
  const height = 150;
  const pos = contextMenuPosition({
    x: 100,
    y: 700,
    width: CONTEXT_MENU_DEFAULT_WIDTH,
    height,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.equal(pos.vertical, 'above', '下边放不下 ⇒ 翻到上方');
  assert.equal(pos.top, 700 - height);
  assert.ok(pos.top >= CONTEXT_MENU_EDGE_MARGIN);
  assert.ok(pos.top + height <= 800 - CONTEXT_MENU_EDGE_MARGIN, '下边界不溢出');
  assert.equal(pos.side, 'right');
});

test('翻转后仍可能越界：夹紧到视口边距内（右下角同时翻转 + 夹紧）', () => {
  const width = 188;
  const height = 200;
  const pos = contextMenuPosition({
    x: 995,
    y: 795,
    width,
    height,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.equal(pos.side, 'left');
  assert.equal(pos.vertical, 'above');
  assert.equal(pos.left, 1000 - width - CONTEXT_MENU_EDGE_MARGIN, '左夹紧到右边界');
  assert.equal(pos.top, 800 - height - CONTEXT_MENU_EDGE_MARGIN, '上夹紧到下边界');
  assert.ok(pos.left + width <= 1000 - CONTEXT_MENU_EDGE_MARGIN);
  assert.ok(pos.top + height <= 800 - CONTEXT_MENU_EDGE_MARGIN);
});

test('小视口：菜单比视口大也不出现负数，贴边距锚定', () => {
  const pos = contextMenuPosition({
    x: 100,
    y: 100,
    width: 188,
    height: 150,
    viewportWidth: 150,
    viewportHeight: 120,
  });
  assert.equal(pos.left, CONTEXT_MENU_EDGE_MARGIN);
  assert.equal(pos.top, CONTEXT_MENU_EDGE_MARGIN);
  assert.ok(pos.left >= 0 && pos.top >= 0);
});

test('指针在左上边缘 / 负坐标：夹紧到边距，不跑出屏幕', () => {
  const left = contextMenuPosition({
    x: 2,
    y: 2,
    width: 188,
    height: 150,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.equal(left.left, CONTEXT_MENU_EDGE_MARGIN);
  assert.equal(left.top, CONTEXT_MENU_EDGE_MARGIN);

  const negative = contextMenuPosition({
    x: -40,
    y: -20,
    width: 188,
    height: 150,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.equal(negative.left, CONTEXT_MENU_EDGE_MARGIN);
  assert.equal(negative.top, CONTEXT_MENU_EDGE_MARGIN);
});

test('自定义边距参数生效', () => {
  const pos = contextMenuPosition({
    x: 900,
    y: 100,
    width: 188,
    height: 150,
    viewportWidth: 1000,
    viewportHeight: 800,
    margin: 20,
  });
  assert.equal(pos.side, 'left');
  assert.ok(pos.left >= 20);
  assert.ok(pos.left + 188 <= 1000 - 20);
});

/* ------------------------------------------- 2. ContextMenu 组件契约 */

test('ContextMenu 是 role=menu / menuitem 的固定浮层，支持全部菜单项字段', () => {
  assert.match(contextMenuTsx, /import '\.\.\/styles\/context-menu\.css';/);
  assert.match(contextMenuTsx, /role="menu"/);
  assert.match(contextMenuTsx, /role="menuitem"/);
  assert.match(contextMenuTsx, /data-testid=\{testId\}/);
  for (const field of [
    'glyph?: string',
    'icon?: ReactNode',
    'onSelect: () => void',
    'danger?: boolean',
    'disabled?: boolean',
    'testId?: string',
    'title?: string',
    'ariaLabel?: string',
  ]) {
    assert.ok(contextMenuTsx.includes(field), `ContextMenuItem 缺少字段 ${field}`);
  }
  assert.match(contextMenuTsx, /disabled=\{item\.disabled\}/);
  assert.match(contextMenuTsx, /is-danger/);
  assert.match(contextMenuTsx, /title=\{item\.title \?\? item\.label\}/);
  assert.match(contextMenuTsx, /aria-label=\{item\.ariaLabel \?\? item\.title \?\? item\.label\}/);
  // 选中先关菜单再执行动作；stopPropagation 防止冒泡回行/气泡。
  assert.match(contextMenuTsx, /onClose\(\);\s*item\.onSelect\(\);/);
  assert.match(contextMenuTsx, /event\.stopPropagation\(\);/);
});

test('ContextMenu 定位用纯逻辑、Esc/点外/滚动/resize 都会关闭', () => {
  assert.match(contextMenuTsx, /from '\.\.\/lib\/contextMenu'/);
  assert.match(contextMenuTsx, /contextMenuPosition\(/);
  assert.match(contextMenuTsx, /contextMenuHeight\(/);
  assert.match(contextMenuTsx, /menuKeyIntent\(event\.key\)/);
  assert.match(contextMenuTsx, /nextMenuItemIndex\(/);
  assert.match(contextMenuTsx, /window\.addEventListener\('keydown', onKeyDown, true\)/);
  assert.match(contextMenuTsx, /window\.addEventListener\('pointerdown', onPointerDown, true\)/);
  assert.match(contextMenuTsx, /window\.addEventListener\('scroll', onScroll, true\)/);
  assert.match(contextMenuTsx, /window\.addEventListener\('resize', onResize\)/);
  // 右键另一个目标时先关掉当前菜单，避免两个菜单同时在 DOM 里。
  assert.match(contextMenuTsx, /window\.addEventListener\('contextmenu', onContextMenu, true\)/);
  // 菜单自己也不弹原生菜单。
  assert.match(
    contextMenuTsx,
    /onContextMenu=\{\(event\) => \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?event\.stopPropagation\(\);/,
  );
});

/* ------------------------------------------- 3. 会话列表行右键接线 */

test('SessionList 行 li.session-row 有 onContextMenu：preventDefault + stopPropagation', () => {
  assert.equal(sessionList.match(/onContextMenu=/g)?.length, 1, '只挂一个右键入口');
  const rowStart = sessionList.indexOf("'session-row'");
  const itemStart = sessionList.indexOf("className={clsx('session-item'");
  const ctxAt = sessionList.indexOf('onContextMenu=');
  assert.ok(rowStart > 0 && itemStart > rowStart, '找得到行与行内主按钮');
  assert.ok(ctxAt > rowStart && ctxAt < itemStart, 'onContextMenu 挂在 li.session-row 上');

  const handler = sessionList.slice(ctxAt, itemStart);
  assert.match(handler, /event\.preventDefault\(\)/, '拦住 Tauri/WebView 原生右键菜单');
  assert.match(handler, /event\.stopPropagation\(\)/, '不冒泡开第二个菜单');
  assert.match(handler, /x: event\.clientX/);
  assert.match(handler, /y: event\.clientY/);
  // 打开右键菜单前先关闭 `⋯` 菜单（同一时刻只留一个菜单）。
  assert.match(handler, /closeActions\(\);/);
  assert.match(handler, /setContextMenu\(\{/);
});

test('会话右键菜单复用置顶/重命名/删除，且尊重 rowCanPin / rowCanRename', () => {
  const blockStart = sessionList.indexOf('T1368 会话行右键快捷菜单');
  const blockEnd = sessionList.indexOf('return (', blockStart);
  const block = sessionList.slice(blockStart, blockEnd);
  assert.ok(blockStart > 0 && blockEnd > blockStart, '找得到右键菜单项构造块');
  assert.match(block, /if \(rowCanPin\(target\)\)/);
  assert.match(block, /if \(rowCanRename\(target\)\)/);
  assert.match(block, /setSessionPinned\(target\.id, !pinnedNow\)/);
  assert.match(block, /openRename\(target, contextMenu\.anchor\)/);
  assert.match(block, /openDelete\(target, contextMenu\.anchor\)/);
  assert.match(block, /pinnedNow \? t\('session\.unpin'\) : t\('session\.pin'\)/);
  assert.match(block, /t\('session\.rename'\)/);
  assert.match(block, /t\('session\.delete'\)/);
  assert.match(block, /danger: true/);
  for (const testid of [
    'context-session-pin-',
    'context-session-rename-',
    'context-session-delete-',
  ]) {
    assert.ok(block.includes(testid), `缺少菜单项 testid ${testid}`);
  }
});

test('会话右键菜单挂载 ContextMenu：session-context-menu-${id} + 与 ⋯ 菜单互斥', () => {
  assert.match(
    sessionList,
    /import \{ ContextMenu, type ContextMenuItem \} from '\.\/ContextMenu';/,
  );
  assert.match(sessionList, /testId=\{`session-context-menu-\$\{contextMenu\.session\.id\}`\}/);
  assert.match(sessionList, /label=\{t\('contextMenu\.session'\)\}/);
  assert.match(sessionList, /onClose=\{closeContextMenu\}/);
  // 打开 `⋯` 菜单 / 子代理面板时关闭右键菜单。
  assert.match(sessionList, /const toggleActions = [\s\S]{0,200}setContextMenu\(null\);/);
  assert.match(sessionList, /const openSheet = [\s\S]{0,200}setContextMenu\(null\);/);
  // 原有 `⋯` 菜单与 testid 原样保留（不破坏既有交互与 e2e）。
  for (const testid of [
    'session-actions-${session.id}',
    'session-actions-menu-${session.id}',
    'session-pin-${session.id}',
    'session-rename-${session.id}',
    'session-delete-${session.id}',
  ]) {
    assert.ok(sessionList.includes(`data-testid={\`${testid}\`}`), `原有 testid 丢失：${testid}`);
  }
  // 左键切会话与行尾 `⋯` 仍原样。
  assert.match(sessionList, /void selectSession\(session\.id\);/);
  assert.match(sessionList, /toggleActions\(session, event\.currentTarget\)/);
});

/* ------------------------------------------- 4. 对话消息右键接线 */

test('ChatView 消息行有 onContextMenu：覆盖用户/助手消息且只开一个菜单', () => {
  assert.equal(chatView.match(/onContextMenu=/g)?.length, 1, '消息右键只在 article 上挂一次');
  const articleAt = chatView.indexOf('<article');
  const frameAt = chatView.indexOf('className="msg-frame"');
  const ctxAt = chatView.indexOf('onContextMenu=');
  assert.ok(articleAt > 0 && frameAt > articleAt, '找得到消息 article 与 msg-frame');
  assert.ok(
    ctxAt > articleAt && ctxAt < frameAt,
    'onContextMenu 挂在 .msg 消息行（含 user/assistant）',
  );

  const handler = chatView.slice(ctxAt, frameAt);
  assert.match(handler, /event\.preventDefault\(\)/);
  assert.match(handler, /event\.stopPropagation\(\)/);
  assert.match(handler, /x: event\.clientX/);
  assert.match(handler, /y: event\.clientY/);
  assert.match(handler, /setMessageMenu\(\{/);
  // 组件接线 + 稳定 testid。
  assert.match(chatView, /import \{ ContextMenu, type ContextMenuItem \} from '\.\/ContextMenu';/);
  assert.match(chatView, /testId="message-context-menu"/);
  assert.match(chatView, /label=\{t\('contextMenu\.message'\)\}/);
  assert.match(chatView, /onClose=\{closeMessageMenu\}/);
});

test('消息右键复用现有动作：复制 / 收藏 / 分享 / 下载，不新造后端', () => {
  const start = chatView.indexOf('T1368 消息右键快捷菜单');
  const end = chatView.indexOf('return (', start);
  const block = chatView.slice(start, end);
  assert.ok(start > 0 && end > start, '找得到消息右键菜单项构造块');

  // 复制：与 CopyButton 同一个 copyWithFeedback + notify。
  assert.match(chatView, /copyText as copyToClipboard, copyWithFeedback/);
  assert.match(
    block,
    /copyWithFeedback\(copyText\)\.then\(\(toast\) => notify\(toast\.text, toast\.kind\)\)/,
  );
  assert.match(block, /testId: 'message-context-copy'/);

  // 收藏 / 取消收藏：复用 store.toggleFavorite 与现有文案。
  assert.match(block, /toggleFavorite\(\{/);
  assert.match(block, /favorites\.some\(\(item\) => item\.id === message\.id\)/);
  assert.match(block, /favorites\.unstar' : 'favorites\.star'/);
  assert.match(block, /testId: 'message-context-favorite'/);

  // 分享：复用 useMessageShare 的 create / copy / revoke。
  assert.match(chatView, /useMessageShare\(sessionId \?\? null, id\)/);
  assert.match(block, /testId: 'message-context-share'/);
  assert.match(block, /share\.create\(\)/);
  assert.match(block, /testId: 'message-context-share-copy'/);
  assert.match(block, /share\.copy\(\)/);
  assert.match(block, /testId: 'message-context-share-revoke'/);
  assert.match(block, /share\.revoke\(\)/);

  // 下载：复用现有 downloadTurn + messageTurnDocument。
  assert.match(block, /downloadTurn\(/);
  assert.match(block, /messageTurnDocument\(/);
  assert.match(block, /testId: 'message-context-download'/);

  // 无 copyText（工具/推理-only/错误行）时复制/收藏/分享/下载禁用而不是崩。
  assert.ok((block.match(/disabled: !copyText/g) ?? []).length >= 3, '无 copyText 时禁用菜单项');
  assert.match(block, /if \(!copyText\) return;/, '点击处理里也要挡住');
});

test('消息右键不破坏现有 CopyButton / msg-share / MessageTurnActions / 分享条', () => {
  assert.match(chatView, /\{copyText && <CopyButton text=\{copyText\}/);
  assert.match(chatView, /data-testid="msg-share"/);
  assert.match(chatView, /<MessageTurnActions/);
  assert.match(chatView, /data-testid="msg-favorite"/);
  assert.match(chatView, /data-testid="msg-download"/);
  assert.match(chatView, /data-testid="share-link-bar"/);
  assert.match(chatView, /data-testid="share-link-copy"/);
  assert.match(chatView, /data-testid="share-link-revoke"/);
  // MessageTurnActions 自己没有 onContextMenu：右键冒泡到消息行只开一个菜单。
  const actionsAt = chatView.indexOf('function MessageTurnActions');
  assert.ok(actionsAt > 0, 'MessageTurnActions 仍在');
  assert.ok(!chatView.slice(actionsAt).includes('onContextMenu'), '子动作区不另挂右键处理器');
});

/* ------------------------------------------- 5. 样式 / i18n / test 脚本 */

test('context-menu.css：fixed 浮层、z-index 高于普通浮窗、危险/禁用/触屏样式齐全', () => {
  assert.match(contextMenuCss, /\.context-menu \{[\s\S]*?position: fixed;[\s\S]*?z-index: 150;/);
  assert.match(contextMenuCss, /\.context-menu \{[\s\S]*?background: var\(--bg-raised-2\);/);
  assert.match(contextMenuCss, /\.context-menu \{[\s\S]*?box-shadow: var\(--shadow-pop\);/);
  assert.match(contextMenuCss, /\.context-menu-item \{[\s\S]*?min-height: 34px;/);
  assert.match(contextMenuCss, /\.context-menu-item:hover:not\(:disabled\)/);
  assert.match(contextMenuCss, /\.context-menu-item:disabled \{/);
  assert.match(contextMenuCss, /\.context-menu-item\.is-danger/);
  assert.match(contextMenuCss, /var\(--err\)/);
  assert.match(contextMenuCss, /@media \(hover: none\) \{[\s\S]*?min-height: 44px;/);
  // 高于 git-menu(70) / nge-player(80) / running(72)，低于全屏 lightbox(200)。
  const z = Number(/\.context-menu \{[\s\S]*?z-index:\s*(\d+);/.exec(contextMenuCss)?.[1] ?? '0');
  assert.ok(z > 80 && z < 200, `context-menu z-index ${z} 应在 80–200 之间`);
});

test('i18n：新增右键菜单 key 同时有 zh / en，复用现有 key 不动', async () => {
  const messages = await import(pathToFileURL(path.join(SRC, 'lib', 'i18n.ts')).href);
  for (const key of ['contextMenu.label', 'contextMenu.session', 'contextMenu.message']) {
    const entry = messages.MESSAGES[key];
    assert.ok(entry, `缺少 i18n key ${key}`);
    assert.ok(entry.zh?.trim(), `${key} 缺 zh`);
    assert.ok(entry.en?.trim(), `${key} 缺 en`);
  }
  messages.setLang('zh');
  assert.equal(messages.t('contextMenu.label'), '快捷操作');
  assert.equal(messages.t('contextMenu.session'), '会话快捷操作');
  assert.equal(messages.t('contextMenu.message'), '消息快捷操作');
  messages.setLang('en');
  assert.equal(messages.t('contextMenu.label'), 'Quick actions');
  assert.equal(messages.t('contextMenu.session'), 'Session quick actions');
  assert.equal(messages.t('contextMenu.message'), 'Message quick actions');
  messages.setLang('zh');
  // 复用的既有 key 保持原值。
  assert.equal(messages.t('action.copy'), '复制');
  assert.equal(messages.t('session.pin'), '置顶');
  assert.equal(messages.t('favorites.star'), '收藏这个回合');
  assert.equal(messages.t('share.action'), '分享链接');
});

test('context-menu.test.mjs 已加入 apps/web 的 test 脚本', () => {
  assert.match(pkg.scripts.test, /node scripts\/context-menu\.test\.mjs/);
});
