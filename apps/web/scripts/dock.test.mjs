#!/usr/bin/env node
/**
 * 悬浮输入坞（composer dock）—— 2026-12-07 设计回归。
 *
 *   node apps/web/scripts/dock.test.mjs
 *
 * 用户反馈（原话）：「APP 的下方输入框下面太丑了，输入框和选择器应该是整体悬浮在
 * 底部外面通过间距保证美观」「悬浮的输入框要有设计感」。
 *
 * 这里钉住的是「一张卡」而不是「两块拼一起」的五件事：
 *
 *   A. 结构：上下文行在 `.composer` 卡片**内部**（不是兄弟块），
 *      底栏（队列条 / 审批条 / 暂停条 / 卡片）是一个覆盖层 `.composer-dock`；
 *   B. 几何：半径 / 内边距 / 行间距 / 分隔线内缩都走 `:root` 变量；
 *   C. 表面：两层阴影、深色顶部内高光、浅色投影；
 *   D. 焦点：`:focus-within` 的 indigo 下边框保留，另加外环，且 reduced-motion
 *      仍有「不闪」的兜底；
 *   E. 安全距离四处：卡片 margin / 滚动区 padding / 浮层定位 / 变量发布。
 *
 * 纯静态断言（源码 + CSS）：几何的真实浏览器验证在 `composer-margin.test.mjs
 * --e2e`、`e2e-scroll.mjs` 与 `e2e-composer-safe-area.mjs`。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const SRC = path.join(WEB_DIR, 'src');
const CSS = readFileSync(path.join(SRC, 'index.css'), 'utf8');

// `lib/composerState.ts` 无依赖，node 的类型剥离可以直接 import（同 composer-state.test）。
const { showSteerHint } = await import(
  pathToFileURL(path.join(SRC, 'lib', 'composerState.ts')).href
);

const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');
const COMPOSER = read('components/Composer.tsx');
const CONTEXT_BAR = read('components/ContextBar.tsx');
const CHAT_VIEW = read('components/ChatView.tsx');
const DOCK = read('components/ComposerDock.tsx');
const I18N = read('lib/i18n.ts');

const NARROW_QUERY = '@media (max-width: 767px)';

/* ------------------------------------------------------------------ CSS util */

/** 归一化声明块，`a:b` 与 `a: b;` 比较结果一致。 */
const norm = (text) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\s*;\s*/g, ';')
    .trim();

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 在 `from` 之后第一个 `selector { … }` 的块体。 */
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

function depthAt(css, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** 每个 `@media (…) { … }` 的块体。 */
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

function narrowBlock() {
  const block = mediaBodies(CSS, NARROW_QUERY).find((body) => ruleBody(body, '.composer'));
  assert.ok(block, `找不到 ${NARROW_QUERY} 里的 .composer 规则`);
  return block;
}

/* -------------------------------------------------------------------------- */
/* A. 结构：一张卡，不是两块拼一起                                            */
/* -------------------------------------------------------------------------- */

test('1. 上下文行在 composer 卡片内部（不是兄弟块）', () => {
  // ChatView 不再自己渲染 <ContextBar />；它只渲染悬浮坞和卡片。
  assert.doesNotMatch(CHAT_VIEW, /<ContextBar \/>/, 'ChatView 不再渲染兄弟块上下文条');
  assert.match(CHAT_VIEW, /<ComposerDock>/, '底栏是一个覆盖层');

  // Composer 把 <ContextBar /> 渲染在卡片 div 里、composer-body 之后。
  const bodyAt = COMPOSER.indexOf('<div className="composer-body">');
  const barAt = COMPOSER.indexOf('<ContextBar');
  assert.ok(bodyAt > 0, '找不到 composer-body');
  assert.ok(barAt > bodyAt, '上下文行在输入区之后');

  // 卡片根节点就是 `.composer` 的 div：上下文行必须在它的 children 里——
  // 以「最后一个 </div> 之前」为界，保证不是被渲染到卡片外面。
  const cardOpen = COMPOSER.indexOf('className="composer"');
  assert.ok(cardOpen > 0, '找不到 .composer 根节点');
  const afterBar = COMPOSER.slice(COMPOSER.indexOf('/>', barAt) + 2);
  assert.match(afterBar, /^\s*<\/div>\s*\);\s*\}\s*$/, '上下文行后面只剩卡片的闭合标签');
});

test('2. 队列条 / 审批条 / 暂停条仍在卡片上方（DOM 顺序）', () => {
  // 空态分支也有一个 ComposerDock，取会话分支（文件里最后一个）。
  const dockAt = CHAT_VIEW.lastIndexOf('<ComposerDock>');
  assert.ok(dockAt > 0, '找不到 ComposerDock');
  // chat-scroll 之后才是底栏（覆盖层没盖住消息流的起点）。
  assert.ok(CHAT_VIEW.indexOf('className="chat-scroll"') < dockAt, 'dock 在消息流之后');

  const dockBody = CHAT_VIEW.slice(dockAt, CHAT_VIEW.lastIndexOf('</ComposerDock>'));
  const order = [
    'imageNotice && imageNotice.sessionId',
    'busyNotice && busyNotice.sessionId',
    'pauseRecord && (',
    '<QueueBar />',
    '<Composer />',
  ].map((needle) => {
    const at = dockBody.indexOf(needle);
    assert.ok(at >= 0, `底栏里找不到 ${needle}`);
    return at;
  });
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    '顺序必须是 审批/暂停/队列 → 输入卡（卡片在最后，贴着底边）',
  );

  // 卡片在坞里，坞在 .chat 里（覆盖层的定位上下文）。
  assert.match(CHAT_VIEW, /<ComposerDock>\s*\{?[\s\S]*<Composer \/>/);
});

/* -------------------------------------------------------------------------- */
/* B. 几何：变量化的半径 / 内边距 / 间距                                       */
/* -------------------------------------------------------------------------- */

test('3. 卡片半径、内边距、行间距都是 :root 变量且符合规格', () => {
  const root = ruleBody(CSS, ':root', 0, { topLevel: true });
  assert.ok(root, '找不到 :root');
  const rootNorm = norm(root);
  assert.match(rootNorm, /--dock-radius: 22px/, '外卡圆角 22px');
  assert.match(rootNorm, /--dock-radius-inner: 14px/, '内部按钮/输入区 14px');
  assert.match(rootNorm, /--dock-pad: 14px/, '内边距左右/上 14px');
  assert.match(rootNorm, /--dock-pad-bottom: 10px/, '内边距下 10px');
  assert.match(rootNorm, /--dock-gap: 10px/, '输入行与上下文行 10px');

  const card = norm(ruleBody(CSS, '.composer', 0, { topLevel: true }));
  assert.match(
    card,
    /padding: var\(--dock-pad\) var\(--dock-pad\) var\(--dock-pad-bottom\)/,
    '卡片的 padding 走变量，不是魔法数',
  );
  assert.match(card, /border-radius: var\(--dock-radius\)/);
  // 四边一条 1px 描边（悬浮物需要闭合的边），不是上下两条 hairline。
  assert.match(card, /border: 1px solid var\(--border\)/);

  // 上下文行：10px 间距 + 1px 顶边 + 卡片 14px 内边距给出了左右内缩 14px。
  const row = norm(ruleBody(CSS, '.context-bar-wrap', 0, { topLevel: true }));
  assert.match(row, /margin-top: var\(--dock-gap\)/);
  assert.match(row, /border-top: 1px solid var\(--dock-divider\)/);
  assert.doesNotMatch(row, /margin[^;]*-14px/, '不用负外边距作弊：分隔线缩进来自卡片内边距');
});

test('4. 上下文行 1px 分隔线、14px 内缩、chip 去胶囊', () => {
  const root = norm(ruleBody(CSS, ':root', 0, { topLevel: true }));
  // 分隔线 = --border 的 60%（两套主题各一格，这里钉深色那格）。
  assert.match(root, /--dock-divider: rgb\(26 26 26 \/ 60%\)/);
  const light = norm(ruleBody(CSS, ":root[data-theme='light']", 0, { topLevel: true }));
  assert.match(light, /--dock-divider: rgb\(220 220 214 \/ 60%\)/, '浅色同样是 60% 的 --border');

  const chip = norm(ruleBody(CSS, '.context-chip', 0, { topLevel: true }));
  assert.match(chip, /height: 24px/);
  assert.match(chip, /border-radius: 8px/);
  assert.match(chip, /background: none/, '静息态没有底色');
  assert.doesNotMatch(chip, /border:\s*1px solid var\(--line\)/, '不再是胶囊描边');

  // hover 才有底色，用的是统一 token。
  const hoverRule = /button\.context-chip:hover,[\s\S]*?\{([\s\S]*?)\}/.exec(CSS);
  assert.ok(hoverRule, '找不到 button.context-chip:hover 规则');
  assert.match(norm(hoverRule[1]), /background: var\(--bg-hover\)/);
  assert.match(
    norm(ruleBody(CSS, ':root', 0, { topLevel: true })),
    /--bg-hover: var\(--bg-selected\)/,
  );

  // 三项之间的 `·` 挂在每项末尾（换行不产生行首孤点），最后一项（模型）不带。
  const sep = norm(
    ruleBody(CSS, '.context-item:not(.context-model)::after', 0, { topLevel: true }),
  );
  assert.match(sep, /content: '·'/);
  assert.match(sep, /margin-left: 6px/);
  assert.doesNotMatch(CSS, /\.context-sep\b/, '不再用独立分隔元素');
});

/* -------------------------------------------------------------------------- */
/* C. 表面：两层阴影 / 顶部高光 / 渐变                                         */
/* -------------------------------------------------------------------------- */

test('5. 表面是 raised-2 + 渐变，阴影两层（深色另有顶部内高光）', () => {
  const card = norm(ruleBody(CSS, '.composer', 0, { topLevel: true }));
  assert.match(card, /background: var\(--dock-sheen\), var\(--bg-raised-2\)/);
  assert.match(card, /box-shadow: var\(--dock-shadow\)/);

  const root = norm(ruleBody(CSS, ':root', 0, { topLevel: true }));
  // 深色：inset 高光 + 1px 外环 + 34px 环境影（三个逗号分层）。
  assert.match(root, /--dock-highlight: inset 0 1px 0 rgb\(255 255 255 \/ 6%\)/);
  const dark = /--dock-shadow:([^;]+);/.exec(root);
  assert.ok(dark, '缺 --dock-shadow（深色）');
  const darkLayers = dark[1].split('rgb(').length - 1;
  assert.ok(darkLayers >= 2, `深色阴影必须分层，实际：${dark[1]}`);
  assert.match(norm(dark[1]), /0 14px 34px rgb\(0 0 0 \/ 55%\)/);
  assert.match(norm(dark[1]), /0 0 0 1px rgb\(255 255 255 \/ 4%\)/);

  const light = norm(ruleBody(CSS, ":root[data-theme='light']", 0, { topLevel: true }));
  assert.match(
    light,
    /--dock-sheen: linear-gradient\(180deg, rgb\(0 0 0 \/ 1\.5%\), transparent 60%\)/,
  );
  assert.match(
    light,
    /--dock-shadow: 0 1px 2px rgb\(0 0 0 \/ 4%\), 0 10px 28px rgb\(0 0 0 \/ 8%\)/,
    '浅色 = 贴地收边 + 大范围软影，两层',
  );
  assert.match(light, /--dock-highlight: 0 0 0 0 transparent/, '浅色不靠内高光（纸没有金属边）');
});

/* -------------------------------------------------------------------------- */
/* D. 焦点：indigo 下边框 + 外环；reduced-motion 有兜底                        */
/* -------------------------------------------------------------------------- */

test('6. 激活态是整圈 indigo 边框；focus 另加外环 + 光晕，不与阴影互相覆盖', () => {
  // 2026-12-08：左侧竖线删除后，三条状态共享同一条 1px indigo 边框（整圈）。
  assert.match(
    CSS,
    /\.composer\[data-state='focus'\],\s*\n\.composer\[data-state='has-text'\],\s*\n\.composer\[data-state='running'\] \{\s*\n\s*border-color: var\(--indigo\)/,
  );
  assert.doesNotMatch(CSS, /border-bottom-color: var\(--indigo\)/, '不再只点亮底边');
  // 外环 + 光晕：追加在 --dock-shadow 之前，不替换它。
  const focus = norm(
    ruleBody(CSS, ".composer:focus-within:not([data-state='offline'])", 0, { topLevel: true }),
  );
  assert.match(focus, /box-shadow: 0 0 0 2px var\(--indigo-dim\), 0 0 22px -8px/);
  assert.match(focus, /var\(--dock-shadow\)/);
  assert.match(
    norm(ruleBody(CSS, ':root', 0, { topLevel: true })),
    /--indigo-dim: rgb\(91 91 245 \/ 45%\)/,
  );
  // 过渡只动 border-color / box-shadow，不是全局 all。
  assert.match(
    norm(ruleBody(CSS, '.composer', 0, { topLevel: true })),
    /transition: border-color 160ms ease, box-shadow 200ms ease/,
  );

  // reduced-motion：卡片不再过渡，但外环/呼吸的静态兜底还在（不是把状态删掉）。
  const reduced = CSS.slice(CSS.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.composer,\s*\n\s*\.composer-send \{\s*transition: none/);
  // 兜底：跑动呼吸停掉、保留静态外环。
  assert.match(reduced, /\.composer\[data-state='running'\] \{\s*animation: none/);
  assert.match(CSS, /\.composer:focus-within:not\(\[data-state='offline'\]\) \{\s*box-shadow:/);
});

/* -------------------------------------------------------------------------- */
/* E. 安全距离：四处落点用同一批变量                                          */
/* -------------------------------------------------------------------------- */

test('7. 卡片底部留白 = max(…, env(safe-area-inset-bottom) + 8px)', () => {
  const card = norm(ruleBody(CSS, '.composer', 0, { topLevel: true }));
  assert.match(
    card,
    /margin: 0 auto max\(16px, env\(safe-area-inset-bottom, 0px\) \+ 8px\)/,
    '桌面：≥16px 且吃掉安全区',
  );
  const narrow = norm(ruleBody(narrowBlock(), '.composer'));
  assert.match(
    narrow,
    /margin: 0 auto max\(12px, env\(safe-area-inset-bottom, 0px\) \+ 8px\)/,
    '窄屏：≥12px 且吃掉安全区',
  );
  // 卡片下面透出的是页面背景：坞是覆盖层，自己带底色。
  assert.match(
    norm(ruleBody(CSS, '.composer-dock', 0, { topLevel: true })),
    /background: var\(--bg\)/,
  );
});

test('8. 滚动区 padding-bottom 用卡片高度变量，不写字面量', () => {
  const scroll = norm(ruleBody(CSS, '.chat-scroll', 0, { topLevel: true }));
  assert.match(
    scroll,
    /calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/,
    'padding-bottom = 底栏高度 + 12px',
  );
  assert.doesNotMatch(scroll, /padding: 18px 24px 12px/, '旧的 12px 字面量已移除');

  const narrow = norm(ruleBody(narrowBlock(), '.chat-scroll'));
  assert.match(narrow, /calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/);

  // 高度是测量出来的：坞用 ResizeObserver 发布 --composer-dock-h。
  assert.match(DOCK, /setProperty\(\s*'--composer-dock-h'/);
  assert.match(DOCK, /new ResizeObserver\(publish\)/);
  assert.match(DOCK, /removeProperty\('--composer-dock-h'\)/);
});

test('9. 「回到最新」/ toast / 权限卡定位引用同一个高度变量', () => {
  // 消息区浮钮：sticky 的 bottom 跨过整个底栏。
  assert.match(
    norm(ruleBody(CSS, '.scroll-jump', 0, { topLevel: true })),
    /bottom: calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 10px\)/,
  );
  // 手机 toast / 权限卡。
  const narrow = narrowBlock();
  assert.match(
    norm(ruleBody(narrow, '.toasts')),
    /bottom: calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/,
  );
  assert.match(
    norm(ruleBody(narrow, '.modal-backdrop')),
    /padding-bottom: var\( --composer-dock-h, calc\(var\(--composer-h, 0px\) \+ var\(--context-bar-h, 0px\)\) \)/,
    '权限卡停在底栏上沿（旧的 composer + context 只是兜底）',
  );
});

test('10. --context-bar-h 仍被手机端定位规则引用（降级路径）', () => {
  const narrow = narrowBlock();
  // 兜底表达式里还看得到它，保证 publish 顺序变化时不会跳成 0。
  assert.match(norm(ruleBody(narrow, '.modal-backdrop')), /--context-bar-h/);
  assert.match(norm(ruleBody(narrow, '.modal')), /--context-bar-h/);
  // ContextBar 仍然发布它（手机端弹层靠它算底栏兜底高度；左轨已删除）。
  assert.match(CONTEXT_BAR, /setProperty\(\s*'--context-bar-h'/);
  assert.match(
    norm(ruleBody(narrow, '.modal-backdrop')),
    /var\(\s*--composer-dock-h, calc\(var\(--composer-h, 0px\) \+ var\(--context-bar-h, 0px\)\)\s*\)/,
  );
});

/* -------------------------------------------------------------------------- */
/* F. 交互语义未变                                                            */
/* -------------------------------------------------------------------------- */

test('11. 三个 chip 的点击处理（T1091：agent 改为可改绑菜单）', () => {
  // 项目：同一个 picking 开关，打开的仍是 ProjectMenu。
  assert.match(CONTEXT_BAR, /onClick=\{\(\) => setPicking\(\(value\) => !value\)\}/);
  assert.match(CONTEXT_BAR, /<ProjectMenu/);
  // agent：T1091 不再是只读 toast，而是改绑菜单（`toggleAgentMenu` → PATCH agent）。
  assert.match(CONTEXT_BAR, /onClick=\{toggleAgentMenu\}/);
  assert.doesNotMatch(CONTEXT_BAR, /onClick=\{\(\) => notify\(agent\.note, 'info'\)\}/);
  assert.match(CONTEXT_BAR, /switchSessionAgent\(session\.id, agentId\)/);
  assert.doesNotMatch(CONTEXT_BAR, /selectAgent|setSessionAgent/);
  // 模型：能力位在时仍是 ModelPicker（PATCH sessions.model 的那条路径）。
  assert.match(CONTEXT_BAR, /<ModelPicker \/>/);
  // data-context 钩子没变（e2e 与文案都挂在这三个上）。
  for (const kind of ['project', 'agent', 'model']) {
    assert.match(CONTEXT_BAR, new RegExp(`data-context="${kind}"`));
  }
});

test('12. 发送按钮是 32px 圆形（44 命中区），实底 / 禁用 / 停止三态仍是既有语义', () => {
  const send = norm(ruleBody(CSS, '.composer .composer-send', 0, { topLevel: true }));
  assert.match(send, /width: 44px/);
  assert.match(send, /height: 44px/);
  assert.match(send, /border-radius: 8px/);
  assert.match(send, /font-size: 15px/);
  // 视觉圆 32（T835：宽窄同一套——盒是命中区，圆由 ::after 画）。
  assert.match(
    norm(ruleBody(CSS, '.composer .composer-send::after', 0, { topLevel: true })),
    /width: 32px/,
  );
  assert.match(
    norm(ruleBody(CSS, '.composer .composer-send::after', 0, { topLevel: true })),
    /border-radius: 50%/,
  );

  const dim = norm(
    ruleBody(CSS, ".composer .composer-send[data-tone='dim']", 0, { topLevel: true }),
  );
  assert.match(dim, /color: var\(--text-faint\)/);
  assert.match(
    norm(ruleBody(CSS, ".composer .composer-send[data-tone='dim']::after", 0, { topLevel: true })),
    /border-color: var\(--border\)/,
    '禁用是透明底 + 1px 描边（画在圆上）',
  );

  const filled = norm(
    ruleBody(CSS, ".composer .composer-send[data-tone='filled']", 0, { topLevel: true }),
  );
  assert.match(filled, /color: #ffffff/, '实底上是白色箭头');
  assert.match(
    norm(
      ruleBody(CSS, ".composer .composer-send[data-tone='filled']::after", 0, { topLevel: true }),
    ),
    /background: var\(--indigo\)/,
  );

  const stop = norm(
    ruleBody(CSS, ".composer .composer-send[data-tone='stop']", 0, { topLevel: true }),
  );
  assert.match(stop, /color: #ffffff/);
  assert.match(
    norm(ruleBody(CSS, ".composer .composer-send[data-tone='stop']::after", 0, { topLevel: true })),
    /background: var\(--err\)/,
    '运行态仍是 ■ + err 底色（abort/break 不变）',
  );
});

/* -------------------------------------------------------------------------- */
/* G. 无用的文案：常驻提示行删除，只在需要时提示                              */
/* -------------------------------------------------------------------------- */

test('13. 常驻键盘提示行不再渲染（反向断言）', () => {
  // 组件与 CSS 都没有那一行（标签 / 全量提示 / 手机短提示 / demo 备注）。
  assert.doesNotMatch(COMPOSER, /composer-label-row/);
  assert.doesNotMatch(COMPOSER, /composer-hint/);
  assert.doesNotMatch(COMPOSER, /composer\.hint'(\.compact)?/);
  assert.doesNotMatch(COMPOSER, /data-composer-label|data-composer-hint/);
  assert.doesNotMatch(CSS, /\.composer-label/);
  assert.doesNotMatch(CSS, /\.composer-hint/);
  // i18n 里那几条也不再留着（孤儿 key 清掉），中断提示保留在 Stop 旁。
  assert.doesNotMatch(I18N, /'composer\.hint':/);
  assert.doesNotMatch(I18N, /'composer\.hint\.compact':/);
  assert.doesNotMatch(I18N, /'composer\.label/);
  assert.match(I18N, /'composer\.hint\.interrupt':/);
  assert.match(COMPOSER, /className="composer-stop-hint"/);
});

test('14. 只有「运行中 && 有草稿 && 支持 steer」才在上下文行尾提示', () => {
  // 纯函数（组件与测试共用同一个判据）。
  assert.equal(showSteerHint({ running: true, hasDraft: true, steer: true }), true);
  assert.equal(showSteerHint({ running: true, hasDraft: false, steer: true }), false);
  assert.equal(showSteerHint({ running: false, hasDraft: true, steer: true }), false);
  assert.equal(showSteerHint({ running: false, hasDraft: false, steer: true }), false);
  // daemon 不支持 steer 时 Enter 是排队不是插话：文案不能说谎。
  assert.equal(showSteerHint({ running: true, hasDraft: true, steer: false }), false);

  // 组件接线：Composer 计算 boolean → ContextBar 只在 true 时渲染。
  assert.match(
    COMPOSER,
    /const steerHint = showSteerHint\(\{ running, hasDraft, steer: steerOn \}\)/,
  );
  // 2026-12-08：同一行还要传「该 agent 不支持运行中插话」的解释位
  // （opencode / workbuddy：daemon 支持、agent 不支持 → 回车排队）。
  assert.match(COMPOSER, /const steerUnavailable = showQueueFallbackHint\(\{/);
  assert.match(COMPOSER, /steerQueue=\{queueOn\}/);
  assert.match(COMPOSER, /steerUnavailable=\{steerUnavailable\}/);
  // 行尾提示仍然只在判据为 true 时渲染（现在是「解释位 / 插话提示 / 无」三选一）。
  assert.match(CONTEXT_BAR, /\{steerUnavailable \? \(/);
  assert.match(CONTEXT_BAR, /: steerHint \? \(/);
  assert.match(CONTEXT_BAR, /data-composer-steer-hint="1"/);
  assert.match(CONTEXT_BAR, /data-composer-steer-hint="unavailable"/);
  // 行尾一句 11px 弱化文案。
  assert.match(
    norm(ruleBody(CSS, '.context-steer-hint', 0, { topLevel: true })),
    /font-size: 11px/,
  );
  assert.match(
    norm(ruleBody(CSS, '.context-steer-hint', 0, { topLevel: true })),
    /margin-left: auto/,
  );
});

test('15. placeholder 缩短为中英短句，禁用态那句保留', () => {
  assert.match(I18N, /'composer\.placeholder': \{\s*zh: '问点什么…',\s*en: 'Ask anything…',/);
  assert.doesNotMatch(I18N, /问点什么…（ \/ 命令/);
  assert.doesNotMatch(I18N, /Ask anything… \( \/ commands/);
  // 没有会话时仍是那句引导，没有被一起删掉。
  assert.match(I18N, /'composer\.placeholder\.noSession': \{\s*zh: '先选择或新建一个会话'/);
  // 离线态文案也保留（Composer 里仍然引用）。
  assert.match(COMPOSER, /t\('status\.offlineComposer'\)/);
});
