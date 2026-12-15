#!/usr/bin/env node
/**
 * 窄屏内容层 × App 逐项对齐（T714，2026-12-12）。
 *
 *   node apps/web/scripts/narrow-content-parity.test.mjs
 *
 * 用户要求：窄屏（≤900px）的**会话列表 / 对话页 / 连接配对**按 App 的实际实现
 * 对齐，宽屏（≥901px）一格不动。参照物是 App 的源码，不是截图：
 *
 *   `apps/mobile/src/components/SessionRow.tsx`       会话行
 *   `apps/mobile/src/components/MessageBubble.tsx`    消息块
 *   `apps/mobile/src/layout/bubble.ts`                气泡宽度（88% / 92%）
 *   `apps/mobile/src/components/ToolCard.tsx`         工具卡
 *   `apps/mobile/src/screens/ConnectScreen.tsx`       连接配对
 *
 * 每一条都断言**具体数值**（行高 60 / 间距 12 / 88% / 圆角 16 / 44 触控…），
 * 并且断言那些规则**只**在 `@media (max-width: 900px)` 里 —— 宽屏不匹配任何一条。
 * 真实浏览器在 390×844 的实测 + 截图由 `scripts/capture-narrow-content.mjs` 复核。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const APP = path.join(REPO_ROOT, 'apps', 'mobile', 'src');

const read = (relative) => readFileSync(path.join(WEB_DIR, relative), 'utf8');
const appRead = (relative) => readFileSync(path.join(APP, relative), 'utf8');

const CSS = read('src/index.css');
const SESSION_LIST = read('src/components/SessionList.tsx');
const CHAT_VIEW = read('src/components/ChatView.tsx');
const TOOL_CARD = read('src/components/ToolCard.tsx');
const CONNECT_PAGE = read('src/components/ConnectPage.tsx');

const APP_ROW = appRead('components/SessionRow.tsx');
// T818: the row's meta line moved behind a pure helper; its semantics are
// pinned here too (a source assertion on the real implementation).
const APP_ENGINE = appRead('sessions/engine.ts');
const APP_BUBBLE = appRead('components/MessageBubble.tsx');
const APP_LAYOUT = appRead('layout/bubble.ts');
const APP_TOOL = appRead('components/ToolCard.tsx');
const APP_CONNECT = appRead('screens/ConnectScreen.tsx');
const APP_THEME = appRead('theme/palettes.ts');

const NARROW = '@media (max-width: 900px)';

/* --------------------------------------------------------------- CSS utils */

function depthAt(css, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth = Math.max(0, depth - 1);
  }
  return depth;
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every `@media (max-width: 900px) { … }` body. */
function narrowBodies() {
  const out = [];
  let from = 0;
  for (;;) {
    const at = CSS.indexOf(`${NARROW} {`, from);
    if (at < 0) return out;
    const open = CSS.indexOf('{', at);
    let depth = 0;
    for (let i = open; i < CSS.length; i += 1) {
      if (CSS[i] === '{') depth += 1;
      else if (CSS[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(CSS.slice(open + 1, i));
          from = i;
          break;
        }
      }
    }
  }
}

/** The one ≤900 block that owns this round (it styles `.chat-scroll`). */
function narrowBlock() {
  const block = narrowBodies().find((body) => /\.chat-scroll \{/.test(body));
  assert.ok(block, `找不到 ${NARROW} 里 T714 的那一块（会话列表 / 对话页）`);
  return block;
}

/** Body of the first `selector { … }` at/after `from`. */
function ruleBody(source, selector, from = 0, { topLevel = false } = {}) {
  const re = new RegExp(`(?:^|\\n)[ \\t]*${escapeRe(selector)} \\{`, 'g');
  re.lastIndex = from;
  let match;
  while ((match = re.exec(source))) {
    if (topLevel && depthAt(source, match.index) !== 0) continue;
    const open = source.indexOf('{', match.index);
    let depth = 0;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(open + 1, i);
      }
    }
    return null;
  }
  return null;
}

const norm = (body) =>
  body
    .replace(/\s+/g, ' ')
    .replace(/\s*;\s*/g, ';')
    .trim();

/** `padding: 8px 12px` → [8, 12]; single value repeats. */
function pxList(body, property) {
  const match = new RegExp(`(?:^|;|\\s)${escapeRe(property)}: ([^;]+);`).exec(norm(`${body};`));
  assert.ok(match, `缺 ${property}：${body}`);
  return match[1]
    .trim()
    .split(/\s+/)
    .map((value) => Number.parseFloat(value));
}

function px(body, property) {
  return pxList(body, property)[0];
}

/** A numeric theme constant from `theme/palettes.ts`. */
function themeConst(name) {
  const match = new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\} as const;`).exec(APP_THEME);
  assert.ok(match, `App theme 缺少 ${name}`);
  return match[1];
}

function spacing(name) {
  const match = new RegExp(`\\b${name}: (-?[\\d.]+),`).exec(themeConst('spacing'));
  assert.ok(match, `App spacing.${name} 不存在`);
  return Number(match[1]);
}

function radius(name) {
  const match = new RegExp(`\\b${name}: (-?[\\d.]+),`).exec(themeConst('radius'));
  assert.ok(match, `App radius.${name} 不存在`);
  return Number(match[1]);
}

/** `export const NAME = 0.88;` / `= 12;` out of a pure App module. */
function appConst(source, name) {
  const match = new RegExp(`export const ${name} = ([^;\\n]+);`).exec(source);
  assert.ok(match, `App 缺少常量 ${name}`);
  return Number(Function(`return (${match[1]})`)());
}

/* ------------------------------------------------------------ 1. 会话列表 */

test('1. 会话行高 60px：App 的 12 + 标题 18 + gap 4 + 元信息 14 + 12', () => {
  const block = narrowBlock();
  const item = ruleBody(block, '.shell[data-narrow] .session-item');
  assert.ok(item, '窄屏会话行必须有自己的一条规则（`.shell[data-narrow] .session-item`）');

  // 行高：App 的 row padding（spacing.md）+ 两行 + row gap。
  const pad = spacing('md');
  assert.equal(pad, 12, 'App row padding = spacing.md');
  assert.equal(spacing('xs'), 4, 'App row gap = spacing.xs');

  // 行的 min-height 是文字盒的整数和：标题 15px × 1.2 = 18，元信息 11px 行高 ≈ 14。
  assert.equal(px(item, 'min-height'), 60);
  assert.equal(pxList(item, 'padding-block')[0], 10);
  assert.equal(pxList(item, 'gap')[0], 4);

  // 标题 15/600（App `title`），第二行 11（App `meta`），时间 10（App `time`）。
  const title = norm(ruleBody(block, '.shell[data-narrow] .session-title'));
  assert.match(title, /font-size: 15px/);
  assert.match(title, /font-weight: 600/);
  assert.equal(px(ruleBody(block, '.shell[data-narrow] .session-meta'), 'font-size'), 11);
  assert.equal(px(ruleBody(block, '.shell[data-narrow] .session-time'), 'font-size'), 10);

  // App 侧同一组数字（任何一端单独改都会红）。
  assert.match(APP_ROW, /^ {2}title: \{\n {4}flex: 1,\n {4}fontSize: 15,\n {4}fontWeight: '600',/m);
  assert.match(APP_ROW, /^ {2}meta: \{\n {4}flex: 1,\n {4}fontSize: 11,/m);
  assert.match(APP_ROW, /^ {2}time: \{\n {4}fontSize: 10,/m);
  assert.match(
    APP_ROW,
    /^ {2}row: \{\n {4}padding: spacing\.md,\n {4}marginBottom: spacing\.sm,\n {4}borderRadius: radius\.lg,/m,
  );
});

test('2. 行尾只留一个 44px 操作槽位（App paddingRight 44）', () => {
  const block = narrowBlock();
  const item = norm(ruleBody(block, '.shell[data-narrow] .session-item'));
  // 旧的 touch 预留是 4 + 2 × 44 + 10 = 102px，390 宽下标题只剩 274px。
  assert.match(item, /padding-right: calc\(44px \+ 12px\)/, '行尾 = 44 触控 + 12 内边距');
  assert.match(item, /padding-left: 12px/);
  assert.match(APP_ROW, /rowWithAction: \{\s*\n\s*paddingRight: 44,/);
  // `⋯` 贴右边缘、整行高（App actionButton right/top/bottom 0 / width 44）。
  const dots = norm(ruleBody(block, '.shell[data-narrow] .session-dots'));
  assert.match(dots, /top: 0/);
  assert.match(dots, /bottom: 0/);
  assert.match(dots, /right: 0/);
  assert.match(dots, /height: auto/);
  assert.match(dots, /transform: none/);
  assert.match(
    APP_ROW,
    /actionButton: \{[\s\S]*?right: 0,\s*\n\s*top: 0,\s*\n\s*bottom: 0,\s*\n\s*width: 44,/,
  );
});

test('3. 当前项指示 = 2px indigo 竖条 + 底色，竖条上下各内缩 8px', () => {
  const block = narrowBlock();
  const rail = norm(
    ruleBody(block, '.shell[data-narrow] .session-row.is-active .session-item::before'),
  );
  assert.match(rail, /top: 8px/);
  assert.match(rail, /bottom: 8px/);
  assert.match(rail, /border-radius: 1px/);
  // 底色那一层沿用既有规则（不新造第二种选中态）。那是一条双选择器规则
  // （`.session-row.is-active .session-item, .session-item.is-active`）。
  assert.match(
    CSS,
    /\.session-row\.is-active \.session-item,\n\.session-item\.is-active \{\n {2}background: var\(--bg-selected\);\n\}/,
  );
  assert.match(APP_ROW, /rail: \{[\s\S]*?top: 8,\s*\n\s*bottom: 8,\s*\n\s*width: 2,/);
  assert.match(APP_ROW, /rowSelected: \{\s*\n\s*backgroundColor: colors\.selected,/);
});

test('4. 两行结构 = 标题 + 元信息行（相对时间 + 项目）；不做跨端字段替换', () => {
  // Web：标题 + `[状态点] 相对时间 项目名`；App：标题 + `cwd · 时间`。
  // 两端的**数据源不同**（web 有项目名、App 有 cwd），只对齐结构与字号，
  // 不为了「看起来一致」把一边的字段搬过去。
  assert.match(SESSION_LIST, /<span className="session-title" title=\{session\.title\}>/);
  assert.match(SESSION_LIST, /<span className="session-meta">/);
  assert.match(
    SESSION_LIST,
    /<span className="session-time">\{formatClock\(session\.updated_at\)\}<\/span>/,
  );
  assert.match(SESSION_LIST, /<span className="session-project">\{sessionProject\}<\/span>/);
  // App 的 footer 是 cwd/model + 相对时间。
  // T818 口径变更：App 行的元信息走 `sessionRowMeta(session, projectVisible)`
  // ——无 `projects.select` 时不再显示 cwd（项目标记隐藏），改显示 model。
  // 因此这里断言的是**调用点 + 该 helper 的真实实现**，而不是过期的字段拼接：
  //   有项目：返回 cwd；无项目：返回 model（最后兜底 '—'）。
  assert.match(
    APP_ROW,
    /<Text style=\{styles\.meta\} numberOfLines=\{1\}>\s*\n\s*\{sessionRowMeta\(session, projectVisible\) \|\| '—'\}/,
  );
  assert.match(
    APP_ENGINE,
    /if \(projectVisible && !isEchoSession\(session\)\) \{\s*\n\s*const cwd = text\(session\?\.cwd\);\s*\n\s*if \(cwd\) return cwd;\s*\n\s*\}/,
    '有项目（且非 echo）时 sessionRowMeta 返回 cwd',
  );
  assert.match(
    APP_ENGINE,
    /return text\(session\?\.model\);/,
    '无项目时 sessionRowMeta 返回 model',
  );
  // 行组件不许再自己拼字段：那正是 T818 收口掉的写法。
  assert.doesNotMatch(APP_ROW, /session\.cwd \|\| session\.model/);
  assert.match(APP_ROW, /formatRelative\(session\.updated_at \|\| session\.created_at \|\| ''\)/);
  // 第二行的分工：元信息在左、时间在右（App footer: `meta { flex: 1 }` + `time`），
  // 窄屏用 `order` 换位 —— DOM 顺序不动，读屏顺序仍是「时间 → 项目」。
  const metaProject = norm(
    ruleBody(narrowBlock(), '.shell[data-narrow] .session-meta .session-project'),
  );
  assert.match(metaProject, /order: 1/);
  assert.match(metaProject, /flex: 1 1 auto/);
  const metaTime = norm(ruleBody(narrowBlock(), '.shell[data-narrow] .session-time'));
  assert.match(metaTime, /order: 2/);
  assert.match(metaTime, /margin-left: auto/);
  assert.match(APP_ROW, /^ {2}meta: \{\n {4}flex: 1,\n {4}fontSize: 11,/m);
  assert.match(APP_ROW, /^ {2}time: \{\n {4}fontSize: 10,/m);
  // 两端都**没有**消息数这一列（`docs/TUI.md` 侧栏那一行属于 TUI）：协议里没有
  // `message_count`，要加得逐会话再请求一次 —— 本轮不为了对齐去改协议。
  assert.doesNotMatch(SESSION_LIST, /message_count|messageCount/);
});

test('5. 删除入口位置：行尾 `⋯` → `role="menu"`（与 App 的动作表同义）', () => {
  // Web 的删除是 `⋯` 菜单里的一项（不是行内的常驻 ⌫），菜单项带 `role="menuitem"`。
  assert.match(SESSION_LIST, /className="session-action session-dots"[\s\S]*?aria-haspopup="menu"/);
  assert.match(SESSION_LIST, /role="menu"/);
  assert.match(
    SESSION_LIST,
    /role="menuitem"[\s\S]*?data-testid=\{`session-delete-\$\{session\.id\}`\}/,
  );
  // App 的入口是行尾 44×整行高的 `⋯` + 动作表。
  assert.match(APP_ROW, /testID=\{`session-actions-\$\{session\.id\}`\}/);
  assert.match(APP_ROW, /delayLongPress=\{350\}/);
});

/* -------------------------------------------------------------- 2. 对话页 */

test('6. 对话页：消息区左右 16 / 消息间距 12（App row paddingHorizontal / marginBottom）', () => {
  const block = narrowBlock();
  const scroll = norm(ruleBody(block, '.shell[data-narrow] .chat-scroll'));
  assert.match(
    scroll,
    /padding: 16px 16px calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/,
  );
  assert.equal(spacing('lg'), 16, 'App row paddingHorizontal = spacing.lg');
  assert.equal(spacing('md'), 12, 'App row marginBottom = spacing.md');
  assert.equal(px(ruleBody(block, '.shell[data-narrow] .msg'), 'margin-bottom'), 12);
  // 桌面那一条仍是 18px 24px（窄屏规则不外泄）。
  assert.match(norm(ruleBody(CSS, '.chat-scroll', 0, { topLevel: true })), /padding: 18px 24px/);
});

test('7. 用户气泡 88% / 8·12 / 圆角 16（右上 8）；助理侧没有容器', () => {
  const block = narrowBlock();
  const bubble = norm(ruleBody(block, '.shell[data-narrow] .msg-user .msg-frame'));
  assert.match(bubble, /max-width: 88%/);
  assert.match(bubble, /padding: 8px 12px/);
  assert.match(bubble, /border-radius: 16px/);
  assert.match(bubble, /border-top-right-radius: 8px/);

  // 数值必须与 App 的纯几何模块 / 主题一致。
  assert.equal(appConst(APP_LAYOUT, 'USER_BUBBLE_WIDTH_NARROW'), 0.88);
  assert.equal(appConst(APP_LAYOUT, 'ASSISTANT_BUBBLE_WIDTH'), 0.92);
  assert.equal(spacing('sm'), 8, 'App user bubble paddingVertical = spacing.sm');
  assert.equal(spacing('md'), 12, 'App user bubble paddingHorizontal = spacing.md');
  assert.equal(radius('lg'), 16, 'App bubble radius = radius.lg');
  assert.equal(radius('sm'), 8, 'App bubble top-right = radius.sm');
  assert.match(
    APP_BUBBLE,
    /userBubble: \{[\s\S]*?borderRadius: radius\.lg,\s*\n\s*borderTopRightRadius: radius\.sm,\s*\n\s*paddingHorizontal: spacing\.md,\s*\n\s*paddingVertical: spacing\.sm,/,
  );
  // 助理侧没有底色 / 边框（两端同一套「容器就是角色的区别」）。
  assert.match(APP_BUBBLE, /bubble: \{\s*\n\s*gap: spacing\.sm,\s*\n\s*\}/);
});

test('8. 角色标签 11/700（只有助理侧），头部到正文 8px', () => {
  const block = narrowBlock();
  const role = norm(ruleBody(block, '.shell[data-narrow] .msg-role'));
  assert.match(role, /font-size: 11px/);
  assert.match(role, /font-weight: 700/);
  assert.equal(px(ruleBody(block, '.shell[data-narrow] .msg-head'), 'margin-bottom'), 8);
  // Web：user 行不画标签（与 App 一致）。
  assert.match(
    CHAT_VIEW,
    /\{message\.role !== 'user' && \(\s*\n\s*<span className=\{clsx\('msg-role', `is-\$\{message\.role\}`\)\}>/,
  );
  assert.match(
    APP_BUBBLE,
    /\{isUser \? null : <Text style=\{styles\.role\}>\{t\('mobile\.chat\.assistant'\)\}<\/Text>\}/,
  );
  assert.match(APP_BUBBLE, /role: \{\s*\n\s*fontSize: 11,\s*\n\s*fontWeight: '700',/);
});

test('9. 工具卡：圆角 12 / 头部 8·12 / 名字 13 / 状态是纯文字（无胶囊）', () => {
  const block = narrowBlock();
  assert.equal(px(ruleBody(block, '.shell[data-narrow] .tool'), 'border-radius'), 12);
  const head = norm(ruleBody(block, '.shell[data-narrow] .tool-head'));
  assert.match(head, /padding: 8px 12px/);
  assert.equal(px(ruleBody(block, '.shell[data-narrow] .tool-name'), 'font-size'), 13);
  // 摘要 / 时间是一条双选择器规则（同一条声明，两个选择器）。
  assert.match(
    block,
    /\.shell\[data-narrow\] \.tool-summary,\n {2}\.shell\[data-narrow\] \.tool-time \{\n {4}font-size: 10px;/,
  );

  const status = norm(ruleBody(block, '.shell[data-narrow] .tool-status'));
  assert.match(status, /border: 0/);
  assert.match(status, /background: transparent/);
  assert.match(status, /font-size: 11px/);
  assert.match(status, /font-weight: 600/);

  // App：radius.md = 12、header padding 8·12、tool 13、status 11/600 纯着色。
  assert.equal(radius('md'), 12);
  assert.match(
    APP_TOOL,
    /header: \{\s*\n\s*flexDirection: 'row',\s*\n\s*alignItems: 'center',\s*\n\s*gap: spacing\.sm,\s*\n\s*paddingHorizontal: spacing\.md,\s*\n\s*paddingVertical: spacing\.sm,/,
  );
  assert.match(APP_TOOL, /tool: \{\s*\n\s*flexShrink: 1,\s*\n\s*fontSize: 13,/);
  assert.match(APP_TOOL, /status: \{\s*\n\s*fontSize: 11,\s*\n\s*fontWeight: '600',/);
  // 桌面（≥901）仍是圆角 8 + 描边胶囊：那两条只在 base 规则里。
  assert.match(norm(ruleBody(CSS, '.tool', 0, { topLevel: true })), /border-radius: 8px/);
  assert.match(
    norm(ruleBody(CSS, '.tool-status', 0, { topLevel: true })),
    /border: 1px solid var\(--border-strong\)/,
  );
});

test('10. 工具卡默认折叠 + 滚动到底行为：语义两端一致，阈值随端不同（有理由）', () => {
  // 折叠态：App 默认全折叠；Web 只在 error / denied 时默认展开（用户靠它看失败
  // 原因）。这一处**保留差异**，写在报告里，不在窄屏偷偷改 JS 行为。
  assert.match(APP_TOOL, /const \[expanded, setExpanded\] = useState\(false\)/);
  assert.match(
    TOOL_CARD,
    /useState\(part\.state\.status === 'error' \|\| part\.state\.status === 'denied'\)/,
  );

  // 贴底跟随：两端都是「在底部才跟随、上滑只加徽标」。
  const stable = read('src/lib/stableView.ts');
  assert.match(stable, /export const BOTTOM_EPS = 32/);
  assert.match(stable, /return stick \? 'follow' : 'badge';/);
  assert.match(appRead('transcript/view-stability.ts'), /export const FOLLOW_THRESHOLD = 48/);
  // 回到底部的浮动按钮阈值：Web 240 / App 320（两端都是「手指/指针离开底部一段
  // 距离才出现」，数值随端不同 —— 这是手感值，不是契约，写在报告里）。
  assert.match(CHAT_VIEW, /const JUMP_VISIBLE_AT = 240/);
  assert.match(appRead('screens/ChatScreen.tsx'), /setJumpVisible\(offset > 320\)/);
});

test('17. 空态语义：首屏在飞 / 搜索筛空 / 过滤空 / 确实为空 各有各的句子', () => {
  // Web：`lib/sessionListPlaceholder.ts` 决定画哪一个（不在组件里堆 if）。
  const placeholder = read('src/lib/sessionListPlaceholder.ts');
  for (const kind of ['loading', 'search-empty', 'filter-empty', 'empty']) {
    assert.ok(placeholder.includes(kind), `web 的占位符判定缺少 ${kind}`);
  }
  // 四个分支的文案各是一条（不是一句「暂无数据」）。
  const zh = read('src/lib/i18n.ts');
  for (const key of [
    'session.search.empty',
    'session.filter.empty',
    'session.empty',
    'session.local.unsynced',
  ]) {
    assert.ok(zh.includes(`'${key}':`), `web 缺少空态文案 ${key}`);
  }
  // App：`sessionEmptyCopy(writable)` 把「没连上」和「确实为空」分成两套（同上）。
  const appList = appRead('components/SessionList.tsx');
  assert.match(appList, /export const sessionEmptyCopy = \(writable: boolean\) => \(\{/);
  assert.match(
    appList,
    /title: writable \? t\('empty\.sessions\.title'\) : t\('mobile\.sessions\.waiting\.title'\)/,
  );
  // `lib/sessionListPlaceholder.ts` 有单测（`session-list-loading.test.mjs`），
  // 这里只钉「窄屏没有另造一套空态」。
  assert.match(SESSION_LIST, /placeholder === 'empty'/);
  assert.match(SESSION_LIST, /placeholder === 'search-empty'/);
  assert.match(SESSION_LIST, /placeholder === 'filter-empty'/);
  assert.match(SESSION_LIST, /placeholder === 'loading'/);
});

/* -------------------------------------------------------- 3. 连接配对 */

test('11. 连接配对：tab 顺序 / 字段顺序两端同一套（直连 → 中继）', () => {
  // Web：`role="tablist"` 里先直连后中继；直连 = 服务地址 → 访问令牌；
  // 中继 = 中继地址 → 配对码（最近配对在它上面，客户端窗口才有）。
  const tabs = CONNECT_PAGE.slice(
    CONNECT_PAGE.indexOf('<div className="mode-switch"'),
    CONNECT_PAGE.indexOf('<form onSubmit={submit}'),
  );
  assert.ok(
    tabs.indexOf("t('connect.mode.direct')") < tabs.indexOf("t('connect.mode.relay')"),
    '直连在前',
  );
  assert.match(CONNECT_PAGE, /<span>\{t\('connect\.field\.baseUrl'\)\}<\/span>/);
  assert.match(CONNECT_PAGE, /<span>\{t\('connect\.field\.token'\)\}<\/span>/);
  assert.match(CONNECT_PAGE, /<span>\{t\('connect\.field\.relayUrl'\)\}<\/span>/);
  assert.match(CONNECT_PAGE, /<span>\{t\('connect\.field\.code'\)\}<\/span>/);
  const directAt = CONNECT_PAGE.indexOf("t('connect.field.baseUrl')");
  const tokenAt = CONNECT_PAGE.indexOf("t('connect.field.token')");
  const relayAt = CONNECT_PAGE.indexOf("t('connect.field.relayUrl')");
  const codeAt = CONNECT_PAGE.indexOf("t('connect.field.code')");
  assert.ok(directAt > 0 && tokenAt > directAt, '直连：地址 → 令牌');
  assert.ok(relayAt > 0 && codeAt > relayAt, '中继：中继地址 → 配对码');

  // App：同一顺序（segment 先 direct 后 relay；relay 里 relayUrl 在 code 前）。
  const seg = APP_CONNECT.slice(
    APP_CONNECT.indexOf('<View style={styles.segment}>'),
    APP_CONNECT.indexOf('<View style={styles.card}>'),
  );
  assert.ok(seg.indexOf("t('mobile.mode.direct')") < seg.indexOf("t('mobile.mode.relay')"));
  const appRelayAt = APP_CONNECT.indexOf("t('connect.field.relayUrl')");
  const appCodeAt = APP_CONNECT.indexOf("t('mobile.field.codeLabel')");
  assert.ok(appRelayAt > 0 && appCodeAt > appRelayAt, 'App：中继地址 → 配对码');
});

test('12. 连接配对：卡片 16 / 圆角 16，标签 11·700 大写，输入框 44 高 + 16px', () => {
  const block = narrowBlock();
  const card = norm(ruleBody(block, '.connect-card'));
  assert.match(card, /padding: 16px/);
  assert.match(card, /border-radius: 16px/);
  assert.equal(spacing('lg'), 16, 'App card padding = spacing.lg');
  assert.equal(radius('lg'), 16, 'App card radius = radius.lg');

  const label = norm(ruleBody(block, '.connect-card .field > span'));
  assert.match(label, /font-size: 11px/);
  assert.match(label, /font-weight: 700/);
  assert.match(label, /letter-spacing: 0.6px/);
  assert.match(label, /text-transform: uppercase/);
  // 标签样式只落在 `<span>` 上：`.field` 带着 input，text-transform / letter-spacing
  // 会被表单控件继承，把 URL 显示成大写、配对码加字距。
  const field = norm(ruleBody(block, '.connect-card .field'));
  assert.doesNotMatch(field, /text-transform/);
  assert.doesNotMatch(field, /letter-spacing/);
  assert.match(
    APP_CONNECT,
    /label: \{\s*\n\s*marginTop: spacing\.xs,\s*\n\s*fontSize: 11,\s*\n\s*fontWeight: '700',\s*\n\s*textTransform: 'uppercase',\s*\n\s*letterSpacing: 0.6,/,
  );

  const input = norm(ruleBody(block, '.connect-card .field input'));
  assert.match(input, /min-height: 44px/);
  assert.match(input, /padding: 11px 12px/);
  assert.match(input, /border-radius: 12px/);
  // iOS Safari 对 <16px 的输入框会放大整页 —— 这一处刻意不追 App 的 14。
  assert.match(input, /font-size: 16px/);
  assert.equal(radius('md'), 12, 'App input radius = radius.md');

  // 配对码：mono / 18 / 字距 2（App `codeInput`）。
  const code = norm(ruleBody(block, ".connect-form input[name='code']"));
  assert.match(code, /font-family: var\(--mono\)/);
  assert.match(code, /font-size: 18px/);
  assert.match(code, /letter-spacing: 2px/);
  assert.match(
    APP_CONNECT,
    /codeInput: \{\s*\n\s*fontFamily: mono,\s*\n\s*fontSize: 18,\s*\n\s*letterSpacing: 2,/,
  );

  // 768–900 这一段没有 ≤767 那条全局 `.btn { min-height: 44px }`，这里补上。
  assert.match(norm(ruleBody(block, '.connect-card .btn')), /min-height: 44px/);
  assert.match(norm(ruleBody(block, '.mode-btn')), /min-height: 44px/);
});

test('13. 配对码输入框：文本键盘 + one-time-code + 自动大写 + 11 字符（= App）', () => {
  const code = CONNECT_PAGE.slice(
    CONNECT_PAGE.indexOf('name="code"'),
    CONNECT_PAGE.indexOf("t('connect.field.codeHint.before')"),
  );
  assert.match(code, /inputMode="text"/);
  assert.match(code, /autoComplete="one-time-code"/);
  assert.match(code, /autoCapitalize="characters"/);
  assert.match(code, /maxLength=\{11\}/);
  // 大写发生在 onChange（粘贴也走这里），连字符在 onBlur 由 formatRelayCode 补。
  assert.match(code, /setCode\(event\.target\.value\.toUpperCase\(\)\)/);
  assert.match(code, /onBlur=\{\(\) => setCode\(\(current\) => formatRelayCode\(current\)\)\}/);
  // App：同一套（首字母大写 + 11 上限 + onChange 转大写 + onBlur 补连字符）。
  assert.match(APP_CONNECT, /autoCapitalize="characters"/);
  assert.match(APP_CONNECT, /maxLength=\{11\}/);
  assert.match(APP_CONNECT, /setCode\(value\.toUpperCase\(\)\)/);
  assert.match(APP_CONNECT, /setCode\(\(current\) => formatRelayCode\(current\)\)/);
});

test('14. 错误文案语义：连不上 / token 错 / 中继断开各有自己的句子', () => {
  // Web：表单级错误 + `connectErrorCopy(code)`（服务端错误码 → 标题 + 正文）。
  const copy = read('src/lib/errorCopy.ts');
  for (const family of ['connect.error.relayUrlRequired', 'error.invalidCode.body']) {
    assert.ok(CONNECT_PAGE.includes(family), `配对页缺少 ${family}`);
  }
  assert.match(CONNECT_PAGE, /connectErrorCopy\(error, errorCode\)/);
  // 三类错误在两端都是**分开的句子**，不是一句「连接失败」。
  const zh = read('src/lib/i18n.ts');
  assert.match(zh, /'connect\.error\.relayUrlRequired': \{/);
  assert.match(zh, /'error\.invalidCode\.body': \{/);
  assert.ok(copy.includes('unauthorized') || copy.includes('invalid'), 'token 错有单独文案');
  // App：`peerProblemFromError` 把 bad-code / relay-offline / unknown 分成三类，
  // 各有自己的 copy key。
  const confirm = appRead('screens/connect-confirm.ts');
  for (const problem of ["'bad-code'", "'relay-offline'", "'no-identity'", "'unknown'"]) {
    assert.ok(confirm.includes(problem), `App 少了 ${problem}`);
  }
  // 两端都不把 HTTP 码直接甩给用户：web 的 rawDetail 只作为小字补充。
  assert.match(CONNECT_PAGE, /rawDetail \? \(/);
});

/* ---------------------------------------------------- 4. 宽屏零变化 / 边界 */

test('15. 所有 T714 规则只在 ≤900 的块里；宽屏的旧数值一条都没被改', () => {
  const block = narrowBlock();
  // 窄屏这几组选择器在块外**不存在**（不靠 `min-width: 901` 擦屁股）。
  const outside = CSS.replace(block, '');
  for (const selector of [
    '.shell[data-narrow] .session-item',
    '.shell[data-narrow] .chat-scroll',
    '.shell[data-narrow] .msg-user .msg-frame',
    '.shell[data-narrow] .tool-status',
  ]) {
    assert.ok(
      !new RegExp(`(?:^|\\n)[ \\t]*${escapeRe(selector)} \\{`).test(outside),
      `${selector} 必须在 ≤900 块内`,
    );
  }
  assert.ok(!CSS.includes('@media (min-width: 901px)'), '不需要桌面覆盖块');

  // 桌面的 base 规则原样：行 48 / 标题 13 / 气泡 78% · 12 / 工具卡 8 / 消息区 24。
  assert.match(norm(ruleBody(CSS, '.session-item', 0, { topLevel: true })), /min-height: 48px/);
  assert.match(norm(ruleBody(CSS, '.session-title', 0, { topLevel: true })), /font-size: 13px/);
  assert.match(
    norm(ruleBody(CSS, '.msg-user .msg-frame', 0, { topLevel: true })),
    /max-width: 78%/,
  );
  assert.match(
    norm(ruleBody(CSS, '.msg-user .msg-frame', 0, { topLevel: true })),
    /border-radius: 12px/,
  );
  assert.match(norm(ruleBody(CSS, '.msg', 0, { topLevel: true })), /margin: 0 auto 14px/);
  assert.match(norm(ruleBody(CSS, '.connect-card', 0, { topLevel: true })), /padding: 22px 24px/);
  assert.match(norm(ruleBody(CSS, '.field input', 0, { topLevel: true })), /font-size: 13px/);
});

test('16. 数据语义没有跨端替换：web 留分支 chip / 项目名，App 留 loop chip / cwd', () => {
  // web 会话行有「项目名」这一列（App 是 cwd）；App 的 loop chip 不属于 web。
  assert.match(SESSION_LIST, /session-project/);
  // T818 口径变更：App 行不再直接拼 `cwd || model`，而是走
  // `sessionRowMeta(session, projectVisible)`——无 `projects.select` 时 cwd
  // （项目标记）隐藏、改显示 model。语义仍由 helper 的真实实现保证：
  // 「有项目 → cwd，无项目 → model」，所以这里断言调用点 + 两条分支，
  // 比原来的字段字面量更强（不替换字段，只是把项目标记的可见性收进同一个判据）。
  assert.match(APP_ROW, /sessionRowMeta\(session, projectVisible\)/);
  assert.match(
    APP_ENGINE,
    /if \(projectVisible && !isEchoSession\(session\)\)/,
    '有项目走 cwd 分支',
  );
  assert.match(APP_ENGINE, /if \(cwd\) return cwd;/, '有项目返回 cwd');
  assert.match(APP_ENGINE, /return text\(session\?\.model\);/, '无项目返回 model');
  assert.doesNotMatch(APP_ROW, /session\.cwd \|\| session\.model/, 'App 行不再直接拼字段');
  // composer 区一行没动：这一轮不碰 `Composer.tsx` / `.composer*`。
  const block = narrowBlock();
  const composer = read('src/components/Composer.tsx');
  assert.match(composer, /data-composer-attach="1"/);
  // 只有 `var(--composer-dock-h)` 这类**变量引用**允许出现（对话区的底部留白
  // 本来就要跟着输入卡高度走）；选择器一条都不许有。
  assert.doesNotMatch(block, /^\s*\.composer/m, 'T714 的 ≤900 块里不许出现 composer 选择器');
});
