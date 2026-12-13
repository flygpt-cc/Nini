#!/usr/bin/env node
/**
 * 窄屏内容层 × App 对齐 — 真实浏览器实测 + 截图（T714，2026-12-12）。
 *
 *   node apps/web/scripts/capture-narrow-content.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/capture-narrow-content.mjs
 *
 * 本轮的源级契约由 `scripts/narrow-content-parity.test.mjs` 守（数字逐项对
 * App 的 `SessionRow.tsx` / `MessageBubble.tsx` / `layout/bubble.ts` /
 * `ToolCard.tsx` / `ConnectScreen.tsx`）；这里在真 build + headless Chrome 里用
 * **390×844** 复核盒子，并把证据拍下来：
 *
 *   会话列表  行高 60 / 标题 15·600 / 元信息 11 + 时间 10 / 当前项 2px 竖条
 *             上下各内缩 8px / 行尾 `⋯` 44 宽、占满整行高、贴右边缘
 *   对话页    消息区左右 16 / 消息间距 12 / 用户气泡 88% 宽 · 8·12 内边距 ·
 *             圆角 16（右上 8）/ 角色标签 11·700 / 工具卡圆角 12 + 状态纯文字
 *   连接配对  卡片 16 内边距 · 圆角 16 / 字段标签 11·700 大写 / 输入框 44 高 ·
 *             16px 字号 · 圆角 12 / 配对码 mono 18 · 字距 2
 *
 * **1280 反证**：同一份 build 在宽屏量一遍，确认上面每一条都**没有**外泄
 * （行高 48 / 标题 13 / 消息 14 + 24 留白 / 气泡 78% + 圆角 12 / 工具卡 8 +
 * 描边胶囊 / 连接卡 22·24 内边距）。
 *
 * 截图：`apps/web/screenshots/narrow-20261212-t714/`
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  setterExpression,
  clickExpression,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR, 'narrow-20261212-t714');

const NARROW = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 900 };

const runner = createRunner();

/* ------------------------------------------------------------------ readouts */

/** 会话列表：行盒子 + 行内排版 + 当前项竖条 + 行尾 `⋯`。 */
const LIST_READ = `(() => {
  const row = document.querySelector('.session-row.is-active') || document.querySelector('.session-row');
  if (!row) return null;
  const item = row.querySelector('.session-item');
  const box = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    const r = (v) => Math.round(v * 100) / 100;
    return { left: r(b.left), right: r(b.right), top: r(b.top), bottom: r(b.bottom), width: r(b.width), height: r(b.height) };
  };
  const active = document.querySelector('.session-row.is-active');
  const activeItem = active ? active.querySelector('.session-item') : item;
  const rail = activeItem ? getComputedStyle(activeItem, '::before') : null;
  const title = document.querySelector('.session-title');
  const time = document.querySelector('.session-time');
  const meta = document.querySelector('.session-meta');
  const dots = row.querySelector('.session-dots');
  const rowBox = box(row);
  const itemBox = box(item);
  const dotsBox = box(dots);
  const titleBox = box(title);
  return {
    row: rowBox,
    item: itemBox,
    paddingLeft: Math.round((titleBox.left - itemBox.left) * 100) / 100,
    paddingRight: Math.round((itemBox.right - titleBox.right) * 100) / 100,
    itemPadding: {
      left: getComputedStyle(item).paddingLeft,
      right: getComputedStyle(item).paddingRight,
    },
    gap: getComputedStyle(item).rowGap || getComputedStyle(item).gap,
    minHeight: getComputedStyle(item).minHeight,
    title: {
      fontSize: getComputedStyle(title).fontSize,
      fontWeight: getComputedStyle(title).fontWeight,
      lineHeight: getComputedStyle(title).lineHeight,
    },
    meta: { fontSize: getComputedStyle(meta).fontSize },
    time: { fontSize: getComputedStyle(time).fontSize },
    rail: rail && {
      width: rail.width,
      top: rail.top,
      bottom: rail.bottom,
      radius: rail.borderTopLeftRadius,
      color: rail.backgroundColor,
    },
    activeBg: activeItem ? getComputedStyle(activeItem).backgroundColor : null,
    dots: dotsBox && {
      width: dotsBox.width,
      height: dotsBox.height,
      right: Math.round((rowBox.right - dotsBox.right) * 100) / 100,
      opacity: getComputedStyle(dots).opacity,
      cursor: getComputedStyle(dots).cursor,
      idleRowDots: (() => {
        const idle = [...document.querySelectorAll('.session-row')].find((row) => !row.classList.contains('is-active'));
        const idleDots = idle ? idle.querySelector('.session-dots') : null;
        return idleDots ? getComputedStyle(idleDots).opacity : null;
      })(),
    },
  };
})()`;

/** 对话页：消息区留白 / 消息间距 / 用户气泡 / 角色标签 / 工具卡。 */
const CHAT_READ = `(() => {
  const scroller = document.querySelector('.chat-scroll');
  const rows = [...document.querySelectorAll('.msg')];
  const user = document.querySelector('.msg-user .msg-frame');
  const assistant = document.querySelector('.msg-assistant .msg-frame');
  const role = document.querySelector('.msg-assistant .msg-role') || document.querySelector('.msg-role:not(.is-user)');
  const tool = document.querySelector('.tool');
  const status = document.querySelector('.tool-status');
  const head = document.querySelector('.msg-head');
  if (!scroller || rows.length === 0) return null;
  const num = (v) => Math.round(Number.parseFloat(v) * 100) / 100;
  const cs = getComputedStyle(scroller);
  const userBox = user ? user.getBoundingClientRect() : null;
  const userParent = user ? user.parentElement.getBoundingClientRect() : null;
  return {
    scroller: {
      paddingLeft: num(cs.paddingLeft),
      paddingRight: num(cs.paddingRight),
      paddingTop: num(cs.paddingTop),
    },
    msg: {
      marginBottom: num(getComputedStyle(rows[0]).marginBottom),
    },
    head: head ? { marginBottom: num(getComputedStyle(head).marginBottom) } : null,
    userBubble: user && {
      maxWidth: getComputedStyle(user).maxWidth,
      shareOfRow: userParent ? Math.round((userBox.width / userParent.width) * 1000) / 1000 : null,
      paddingTop: num(getComputedStyle(user).paddingTop),
      paddingLeft: num(getComputedStyle(user).paddingLeft),
      radius: getComputedStyle(user).borderTopLeftRadius,
      radiusTopRight: getComputedStyle(user).borderTopRightRadius,
    },
    assistant: assistant && { background: getComputedStyle(assistant).backgroundColor },
    role: role && { fontSize: getComputedStyle(role).fontSize, fontWeight: getComputedStyle(role).fontWeight },
    tool: tool && {
      radius: getComputedStyle(tool).borderTopLeftRadius,
      headPadding: getComputedStyle(tool.querySelector('.tool-head')).padding,
      name: getComputedStyle(tool.querySelector('.tool-name')).fontSize,
      status: status && {
        fontSize: getComputedStyle(status).fontSize,
        fontWeight: getComputedStyle(status).fontWeight,
        borderWidth: getComputedStyle(status).borderTopWidth,
        background: getComputedStyle(status).backgroundColor,
        padding: getComputedStyle(status).padding,
      },
    },
  };
})()`;

/** 连接配对：卡片 / 标签 / 输入框 / 配对码 / tab。 */
const CONNECT_READ = `(() => {
  const card = document.querySelector('.connect-card');
  if (!card) return null;
  const nums = (v) => Math.round(Number.parseFloat(v) * 100) / 100;
  const cs = getComputedStyle(card);
  const field = document.querySelector('.field');
  const label = field ? field.querySelector('span') : null;
  const input = field ? field.querySelector('input') : null;
  const code = document.querySelector('input[name="code"]');
  const base = document.querySelector('input[name="baseUrl"]');
  const token = document.querySelector('input[name="token"]');
  const modeBtns = [...document.querySelectorAll('.mode-btn')];
  const form = document.querySelector('.connect-form');
  const order = form
    ? [...form.querySelectorAll('.field > span')].map((el) => (el.textContent || '').trim())
    : [];
  return {
    card: { padding: cs.padding, radius: cs.borderTopLeftRadius },
    label: label && {
      fontSize: getComputedStyle(label).fontSize,
      fontWeight: getComputedStyle(label).fontWeight,
      transform: getComputedStyle(label).textTransform,
      letterSpacing: getComputedStyle(label).letterSpacing,
    },
    input: input && {
      minHeight: getComputedStyle(input).minHeight,
      height: nums(input.getBoundingClientRect().height),
      fontSize: getComputedStyle(input).fontSize,
      radius: getComputedStyle(input).borderTopLeftRadius,
      padding: getComputedStyle(input).padding,
    },
    code: code && {
      fontFamily: getComputedStyle(code).fontFamily,
      fontSize: getComputedStyle(code).fontSize,
      letterSpacing: getComputedStyle(code).letterSpacing,
      autocomplete: code.getAttribute('autocomplete'),
      inputMode: code.getAttribute('inputmode'),
      autocapitalize: code.getAttribute('autocapitalize'),
      maxlength: code.getAttribute('maxlength'),
      placeholder: code.placeholder,
    },
    order,
    directFields: [base ? base.name : null, token ? token.name : null],
    mode: modeBtns.map((el) => ({
      text: (el.textContent || '').trim(),
      minHeight: getComputedStyle(el).minHeight,
      fontSize: getComputedStyle(el).fontSize,
    })),
  };
})()`;

/* ------------------------------------------------------------------ helpers */

const near = (actual, want, tolerance = 1) => Math.abs(actual - want) <= tolerance;

async function loadMock(page, base, theme, viewport) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.mobile ? 2 : 1,
    mobile: Boolean(viewport.mobile),
  });
  // 390 的截图要按**真手机**取：`hover: none` ⇒ 行尾 `⋯` 常显（桌面鼠标模态下
  // 只有 hover / 选中行才显示）。宽屏那一档不启用（CDP 的 maxTouchPoints 必须 ≥1）。
  if (viewport.mobile) {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }
  await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
  await page.waitFor(`document.readyState === 'complete'`, 20000);
  await page.evaluate(`localStorage.setItem('nini.theme', ${JSON.stringify(theme)})`);
  await page.send('Page.reload');
  const ready = await page.waitFor(
    `!!document.querySelector('.composer textarea') && !document.querySelector('.composer textarea').disabled`,
    25000,
  );
  if (!ready) throw new Error(`mock 控制台没起来（${theme}）`);
  await sleep(450);
}

/** 窄屏落地在会话列表（T822 ①）；只有停在对话屏时才用会话头部的 `‹ 会话` 回列表。 */
async function toList(page) {
  if (await page.evaluate(`!!document.querySelector('[data-testid="chat-back"]')`)) {
    await page.evaluate(clickExpression('[data-testid="chat-back"]'));
  }
  const ok = await page.waitFor(
    `getComputedStyle(document.querySelector('.sessions')).visibility === 'visible'`,
    8000,
  );
  if (!ok) throw new Error('没能回到会话列表');
  await sleep(260);
}

async function toChat(page) {
  await page.evaluate(clickExpression('.session-item'));
  const ok = await page.waitFor(
    `getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'
     && !!document.querySelector('.chat-scroll .msg')`,
    8000,
  );
  if (!ok) throw new Error('没能进入对话页');
  await sleep(320);
}

/** 让 mock 回一轮：有了 assistant 行才能量角色标签 / 助理侧无容器。 */
async function seedAssistant(page) {
  await page.evaluate(setterExpression('.composer textarea', '窄屏内容层对齐检查'));
  await page.evaluate(clickExpression('[data-composer-send]'));
  const ok = await page.waitFor(`!!document.querySelector('.msg-assistant .msg-role')`, 20000);
  if (!ok) throw new Error('mock 没有产出 assistant 消息');
  await sleep(700);
}

async function shoot(page, name) {
  // 截图前压掉动画与光标（只在截图那一次，产品 CSS 不动）。
  await page.evaluate(`(() => {
    if (document.getElementById('nini-shot-freeze')) return;
    const style = document.createElement('style');
    style.id = 'nini-shot-freeze';
    style.textContent = '*, *::before, *::after { caret-color: transparent !important; animation: none !important; transition: none !important; }';
    document.head.appendChild(style);
  })()`);
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}`);
  return file;
}

async function shootBox(page, selector, name, pad = 10) {
  const rect = await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  if (!rect) throw new Error(`截不到 ${selector}`);
  const viewport = await page.evaluate(`({ w: innerWidth, h: innerHeight })`);
  const x = Math.max(0, Math.floor(rect.x - pad));
  const y = Math.max(0, Math.floor(rect.y - pad));
  const width = Math.min(viewport.w - x, Math.ceil(rect.width + pad * 2));
  const height = Math.min(viewport.h - y, Math.ceil(rect.height + pad * 2));
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x, y, width, height, scale: 2 },
  });
  const file = path.join(OUT, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  log(`· 截图：${path.relative(WEB_DIR, file)}（${width}×${height} @2x）`);
  return file;
}

/* ------------------------------------------------------------------- checks */

function checkList(theme, m) {
  const label = `390 ${theme} 会话列表`;
  runner.check(
    `${label}：行高 60px（App: 12 + 18 + 4 + 14 + 12）`,
    near(m.item.height, 60, 1.5) && m.minHeight === '60px',
    JSON.stringify({ height: m.item.height, minHeight: m.minHeight }),
  );
  runner.check(
    `${label}：标题 15px / 600（App title）`,
    m.title.fontSize === '15px' && m.title.fontWeight === '600',
    JSON.stringify(m.title),
  );
  runner.check(
    `${label}：第二行 = 元信息 11px + 相对时间 10px`,
    m.meta.fontSize === '11px' && m.time.fontSize === '10px',
    JSON.stringify({ meta: m.meta, time: m.time }),
  );
  runner.check(
    `${label}：两行之间的行距 4px（App row gap）`,
    Number.parseFloat(m.gap) === 4,
    m.gap,
  );
  runner.check(
    `${label}：内容左 12 / 右 56（App padding 12 + 行尾 44 槽位）`,
    near(m.paddingLeft, 12, 1) && near(m.paddingRight, 56, 1),
    JSON.stringify({ left: m.paddingLeft, right: m.paddingRight }),
  );
  runner.check(
    `${label}：当前项 = 2px indigo 竖条，上下各内缩 8px（App rail）`,
    m.rail && m.rail.width === '2px' && m.rail.top === '8px' && m.rail.bottom === '8px',
    JSON.stringify(m.rail),
  );
  runner.check(
    `${label}：当前项还有底色（竖条 + 底色两层，App 相同）`,
    m.activeBg && m.activeBg !== 'rgba(0, 0, 0, 0)',
    m.activeBg,
  );
  runner.check(
    `${label}：触屏模态下行尾 \`⋯\` 常显（App 每行都有入口）`,
    Number.parseFloat(m.dots.idleRowDots) >= 0.5,
    JSON.stringify({ idleRowDots: m.dots.idleRowDots }),
  );
  runner.check(
    `${label}：行尾 \`⋯\` = 44 宽 / 整行高 / 贴右边缘（App actionButton）`,
    m.dots &&
      near(m.dots.width, 44) &&
      near(m.dots.height, m.item.height, 1.5) &&
      near(m.dots.right, 0, 1),
    JSON.stringify(m.dots),
  );
}

function checkChat(theme, m) {
  const label = `390 ${theme} 对话页`;
  runner.check(
    `${label}：消息区左右留白 16px（App row paddingHorizontal）`,
    near(m.scroller.paddingLeft, 16) && near(m.scroller.paddingRight, 16),
    JSON.stringify(m.scroller),
  );
  runner.check(
    `${label}：消息块间距 12px（App row marginBottom）`,
    near(m.msg.marginBottom, 12),
    String(m.msg.marginBottom),
  );
  runner.check(
    `${label}：用户气泡最宽 88%（App USER_BUBBLE_WIDTH_NARROW）`,
    m.userBubble && m.userBubble.maxWidth === '88%',
    JSON.stringify(m.userBubble),
  );
  runner.check(
    `${label}：用户气泡 8·12 内边距 / 圆角 16（右上 8）（App userBubble）`,
    m.userBubble &&
      near(m.userBubble.paddingTop, 8) &&
      near(m.userBubble.paddingLeft, 12) &&
      m.userBubble.radius === '16px' &&
      m.userBubble.radiusTopRight === '8px',
    JSON.stringify(m.userBubble),
  );
  runner.check(
    `${label}：助理侧没有容器（无底色，与 App 同一套规则）`,
    m.assistant &&
      (m.assistant.background === 'rgba(0, 0, 0, 0)' || m.assistant.background === 'transparent'),
    JSON.stringify(m.assistant),
  );
  runner.check(
    `${label}：角色标签 11px / 700（App role；user 行不画标签）`,
    m.role && m.role.fontSize === '11px' && m.role.fontWeight === '700',
    JSON.stringify(m.role),
  );
  if (!m.tool) {
    log(`· ${label}：这次 mock 数据里没有可见的工具卡，跳过工具卡三项`);
    return;
  }
  runner.check(
    `${label}：工具卡圆角 12 + 头部内边距 8·12（App radius.md / header）`,
    m.tool.radius === '12px' && m.tool.headPadding === '8px 12px',
    JSON.stringify({ radius: m.tool.radius, head: m.tool.headPadding }),
  );
  runner.check(
    `${label}：工具名 13px（App tool）`,
    m.tool.name === '13px',
    m.tool.name,
  );
  runner.check(
    `${label}：状态是纯文字（11px/600，无边框无底 —— App status 没有胶囊）`,
    m.tool.status &&
      m.tool.status.fontSize === '11px' &&
      m.tool.status.fontWeight === '600' &&
      m.tool.status.borderWidth === '0px' &&
      (m.tool.status.background === 'rgba(0, 0, 0, 0)' || m.tool.status.background === 'transparent') &&
      m.tool.status.padding === '0px',
    JSON.stringify(m.tool.status),
  );
}

function checkConnect(theme, m) {
  const label = `390 ${theme} 连接配对`;
  runner.check(
    `${label}：卡片内边距 16 / 圆角 16（App card）`,
    m.card.padding === '16px' && m.card.radius === '16px',
    JSON.stringify(m.card),
  );
  runner.check(
    `${label}：字段标签 11px / 700 / 大写 / 字距 0.6（App label）`,
    m.label &&
      m.label.fontSize === '11px' &&
      m.label.fontWeight === '700' &&
      m.label.transform === 'uppercase' &&
      near(Number.parseFloat(m.label.letterSpacing), 0.6, 0.05),
    JSON.stringify(m.label),
  );
  runner.check(
    `${label}：输入框 44 触控高 / 16px 字号（iOS 不放大）/ 圆角 12`,
    m.input &&
      m.input.minHeight === '44px' &&
      m.input.height >= 43.5 &&
      m.input.fontSize === '16px' &&
      m.input.radius === '12px',
    JSON.stringify(m.input),
  );
  runner.check(
    `${label}：直连 tab 字段顺序 = 地址 → 令牌（App direct）`,
    JSON.stringify(m.directFields) === JSON.stringify(['baseUrl', 'token']),
    JSON.stringify(m.directFields),
  );
  runner.check(
    `${label}：直连 tab 文案顺序 = Service 地址 → Token（两端同一份文案）`,
    m.order.length === 2 && m.order[0].includes('地址') && m.order[1] === 'Token',
    JSON.stringify(m.order),
  );
  runner.check(
    `${label}：两个 tab 都有 44 触控高（App segment）`,
    m.mode.length === 2 && m.mode.every((item) => item.minHeight === '44px'),
    JSON.stringify(m.mode),
  );
}

function checkConnectRelay(theme, m) {
  const label = `390 ${theme} 连接配对（relay）`;
  runner.check(
    `${label}：字段顺序 = Relay 地址 → 配对码（App relay）`,
    m.order.length === 2 && m.order[0].includes('Relay') && m.order[1].includes('配对码'),
    JSON.stringify(m.order),
  );
  runner.check(
    `${label}：配对码输入框 mono / 18px / 字距 2px（App codeInput）`,
    m.code &&
      /mono/i.test(m.code.fontFamily) &&
      m.code.fontSize === '18px' &&
      near(Number.parseFloat(m.code.letterSpacing), 2, 0.05),
    JSON.stringify(m.code),
  );
  runner.check(
    `${label}：配对码键盘 = 文本 + 自动大写（iOS one-time-code / 首字母大写，与 App 同义）`,
    m.code && m.code.inputMode === 'text' && m.code.autocomplete === 'one-time-code',
    JSON.stringify(m.code),
  );
  runner.check(
    `${label}：配对码最长 11 字符（XXXXX-XXXXX，= App maxLength）`,
    m.code && m.code.maxlength === '11',
    JSON.stringify(m.code),
  );
}

/** 1280 反证：每一条窄屏规则都不生效。 */
function checkWide({ list, chat, connect }) {
  const label = '1280 反证';
  runner.check(
    `${label}：会话行的 min-height 仍是 48 / 标题 13 / 元信息 11 · 时间 10.5（宽屏不动）`,
    list.minHeight === '48px' &&
      list.title.fontSize === '13px' &&
      list.title.fontWeight === '400' &&
      list.meta.fontSize === '11px' &&
      list.time.fontSize === '10.5px',
    JSON.stringify({ minHeight: list.minHeight, title: list.title, time: list.time }),
  );
  runner.check(
    `${label}：行内边距仍是桌面那一份（左 14 / 右按动作槽位算，不是窄屏的 12 / 56）`,
    list.itemPadding.left === '14px' && list.itemPadding.right !== '56px',
    JSON.stringify(list.itemPadding),
  );
  runner.check(
    `${label}：当前项竖条仍是整行高（不是上下内缩 8）`,
    list.rail && list.rail.top === '0px' && list.rail.bottom === '0px',
    JSON.stringify(list.rail),
  );
  runner.check(
    `${label}：消息区左右留白仍是 24（不是 16）`,
    near(chat.scroller.paddingLeft, 24) && near(chat.scroller.paddingRight, 24),
    JSON.stringify(chat.scroller),
  );
  runner.check(
    `${label}：消息间距仍是 14（不是 12）`,
    near(chat.msg.marginBottom, 14),
    String(chat.msg.marginBottom),
  );
  runner.check(
    `${label}：用户气泡仍是 78% / 圆角 12 / 内边距 9·13（不是 88 / 16 / 8·12）`,
    chat.userBubble &&
      chat.userBubble.maxWidth === '78%' &&
      chat.userBubble.radius === '12px' &&
      near(chat.userBubble.paddingTop, 9) &&
      near(chat.userBubble.paddingLeft, 13),
    JSON.stringify(chat.userBubble),
  );
  runner.check(
    `${label}：工具卡仍是圆角 8 + 状态描边胶囊`,
    !chat.tool ||
      (chat.tool.radius === '8px' && Number.parseFloat(chat.tool.status.borderWidth) > 0),
    JSON.stringify(chat.tool),
  );
  runner.check(
    `${label}：连接卡仍是 22·24 内边距 / 圆角 14 / 输入框 13px`,
    connect.card.padding === '22px 24px' &&
      connect.card.radius === '14px' &&
      connect.input.fontSize === '13px' &&
      connect.input.minHeight !== '44px',
    JSON.stringify({ card: connect.card, input: connect.input }),
  );
}

/* -------------------------------------------------------------------- main */

let server;
let chrome;
let cdp;

try {
  await mkdir(OUT, { recursive: true });
  buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });

  const port = await freePort();
  server = await startStaticServer({ port, distDir: DIST });
  const base = `http://127.0.0.1:${port}`;

  chrome = await startChrome();
  cdp = await connectCdp(chrome.wsUrl);

  for (const theme of ['light', 'dark']) {
    const page = await openPage(cdp, 'about:blank');
    await loadMock(page, base, theme, { ...NARROW, mobile: true });

    /* ---- 会话列表 */
    await toList(page);
    const list = await page.evaluate(LIST_READ);
    if (!list) throw new Error(`390 ${theme}：读不到会话行`);
    log(
      `· 390 ${theme} 会话行：高 ${list.item.height} · 标题 ${list.title.fontSize}/${list.title.fontWeight} · ` +
        `左 ${list.paddingLeft} / 右 ${list.paddingRight} · 竖条 ${list.rail?.width}（${list.rail?.top}/${list.rail?.bottom}） · ` +
        `⋯ ${list.dots?.width}×${list.dots?.height}`,
    );
    checkList(theme, list);
    await shoot(page, `0${theme === 'light' ? 1 : 2}-narrow-390-list-${theme}.png`);
    if (theme === 'light') {
      await shootBox(page, '.session-row.is-active', '05-narrow-390-row-light.png', 8);
    }

    /* ---- 对话页 */
    await toChat(page);
    await seedAssistant(page);
    // 展开第一段工具调用，让折叠态的工具卡出现在特写里（不改变默认折叠）。
    await page.evaluate(
      `(() => {
        const head = document.querySelector('.tool-run-head');
        if (head) head.click();
        return true;
      })()`,
    );
    await sleep(320);
    const chat = await page.evaluate(CHAT_READ);
    if (!chat) throw new Error(`390 ${theme}：读不到对话页`);
    log(
      `· 390 ${theme} 对话页：留白 ${chat.scroller.paddingLeft} · 间距 ${chat.msg.marginBottom} · ` +
        `气泡 ${chat.userBubble.maxWidth} / 圆角 ${chat.userBubble.radius}（右上 ${chat.userBubble.radiusTopRight}） · ` +
        `角色 ${chat.role?.fontSize}/${chat.role?.fontWeight} · 工具卡 ${chat.tool?.radius ?? '—'}`,
    );
    checkChat(theme, chat);

    /* ---- 贴底跟随：在尾部时新消息自动跟随；上滑后只加徽标、不动视口 */
    const distance = () =>
      page.evaluate(`(() => {
        const el = document.querySelector('.chat-scroll');
        return el ? Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) : -1;
      })()`);
    const atTail = await distance();
    runner.check(
      `390 ${theme} 对话页：新消息到达时贴在底部（距底 ${atTail}px < 8）`,
      atTail >= 0 && atTail < 8,
      String(atTail),
    );
    const beforeUp = await page.evaluate(`(() => {
      const el = document.querySelector('.chat-scroll');
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 600);
      return { top: Math.round(el.scrollTop), height: el.scrollHeight };
    })()`);
    await sleep(260);
    await page.evaluate(setterExpression('.composer textarea', '上滑时不应该被拉回底部'));
    await page.evaluate(clickExpression('[data-composer-send]'));
    const moved = await page.waitFor(
      `document.querySelector('.chat-scroll').scrollHeight > ${beforeUp.height} + 20`,
      15000,
    );
    const afterUp = await page.evaluate(`(() => {
      const el = document.querySelector('.chat-scroll');
      return {
        top: Math.round(el.scrollTop),
        dist: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
        unread: Boolean(document.querySelector('.scroll-jump [data-unread="1"]')),
        jump: Boolean(document.querySelector('.scroll-jump')),
      };
    })()`);
    runner.check(
      `390 ${theme} 对话页：上滑看历史时新消息不把视口拉回底部（只加未读徽标）`,
      moved === true && Math.abs(afterUp.top - beforeUp.top) < 120 && afterUp.dist > 300,
      JSON.stringify({ before: beforeUp.top, after: afterUp }),
    );
    runner.check(
      `390 ${theme} 对话页：离开底部后出现「回到底部」按钮 + 未读点`,
      afterUp.jump === true,
      JSON.stringify(afterUp),
    );
    // 回到尾部，后面的截图才和 App 的「打开就在最新一条」一致。
    await page.evaluate(`(() => {
      const el = document.querySelector('.chat-scroll');
      el.scrollTop = el.scrollHeight;
      return true;
    })()`);
    await sleep(420);
    await shoot(page, `0${theme === 'light' ? 3 : 4}-narrow-390-chat-${theme}.png`);
    if (theme === 'light') {
      await shootBox(page, '.chat-scroll', '06-narrow-390-transcript-light.png', 0);
      if (chat.tool) {
        // 取**最后一张**（最靠近底部、一定在视口里）工具卡，滚到中间再裁；
        // 第一张常常已被顶栏盖住，裁出来会是顶栏。
        await page.evaluate(`(() => {
          const cards = [...document.querySelectorAll('.tool')];
          const el = cards[cards.length - 1];
          if (!el) return false;
          el.setAttribute('data-shot', '1');
          el.scrollIntoView({ block: 'center' });
          return true;
        })()`);
        await sleep(320);
        await shootBox(page, '[data-shot="1"]', '07-narrow-390-tool-card-light.png', 14);
        await page.evaluate(`(() => {
          const el = document.querySelector('[data-shot="1"]');
          if (el) el.removeAttribute('data-shot');
          return true;
        })()`);
      }
    }

    /* ---- 连接配对 */
    await page.send('Page.navigate', { url: `${base}/connect?lang=zh` });
    const up = await page.waitFor(`!!document.querySelector('.connect-card .field input')`, 20000);
    if (!up) throw new Error(`390 ${theme}：配对页没起来`);
    await sleep(320);
    const connect = await page.evaluate(CONNECT_READ);
    if (!connect) throw new Error(`390 ${theme}：读不到配对页`);
    log(
      `· 390 ${theme} 配对页：卡片 ${connect.card.padding} / ${connect.card.radius} · 标签 ${connect.label?.fontSize}/${connect.label?.fontWeight}${connect.label?.transform} · ` +
        `输入 ${connect.input.fontSize}（${connect.input.height} 高）· 字段 ${connect.order.join(' → ')}`,
    );
    checkConnect(theme, connect);
    await shoot(page, `0${theme === 'light' ? 8 : 9}-narrow-390-connect-${theme}.png`);
    if (theme === 'light') {
      await shootBox(page, '.connect-card', '10-narrow-390-connect-card-light.png', 6);
    }

    // relay tab：字段顺序 + 配对码输入框
    await page.evaluate(clickExpression('.mode-btn:nth-of-type(2)'));
    const relay = await page.waitFor(`!!document.querySelector('input[name="code"]')`, 8000);
    if (!relay) throw new Error(`390 ${theme}：relay tab 没切换`);
    await sleep(260);
    const relayView = await page.evaluate(CONNECT_READ);
    log(
      `· 390 ${theme} 配对页（relay）：字段 ${relayView.order.join(' → ')} · 配对码 ${relayView.code?.fontSize} / ${relayView.code?.letterSpacing}`,
    );
    checkConnectRelay(theme, relayView);
    if (theme === 'light') {
      await shoot(page, '11-narrow-390-connect-relay-light.png');
      await shootBox(page, '.connect-form', '12-narrow-390-connect-fields-light.png', 6);
    }

    await page.send('Page.close');
  }

  /* ---- 1280 反证 */
  const wide = await openPage(cdp, 'about:blank');
  await loadMock(wide, base, 'light', { ...WIDE, mobile: false });
  await wide.evaluate(`(() => {
    const sessions = document.querySelector('.sessions');
    if (sessions) sessions.scrollTop = 0;
  })()`);
  await sleep(200);
  const wideList = await wide.evaluate(LIST_READ);
  await wide.evaluate(clickExpression('.session-item'));
  await wide.waitFor(
    `!!document.querySelector('.chat-scroll .msg') && getComputedStyle(document.querySelector('.chat-col')).visibility === 'visible'`,
    8000,
  );
  await wide.evaluate(`(() => {
    const head = document.querySelector('.tool-run-head');
    if (head) head.click();
  })()`);
  await sleep(320);
  await seedAssistant(wide);
  await wide.evaluate(`(() => {
    const head = document.querySelector('.tool-run-head');
    if (head) head.click();
  })()`);
  await sleep(320);
  const wideChat = await wide.evaluate(CHAT_READ);
  await shoot(wide, '13-wide-1280-counter-proof.png');
  await wide.send('Page.navigate', { url: `${base}/connect?lang=zh` });
  await wide.waitFor(`!!document.querySelector('.connect-card .field input')`, 20000);
  await sleep(320);
  const wideConnect = await wide.evaluate(CONNECT_READ);
  if (!wideList || !wideChat || !wideConnect) throw new Error('1280：读不到盒子');
  log(
    `· 1280：行 ${wideList.row.height} · 标题 ${wideList.title.fontSize} · 对话留白 ${wideChat.scroller.paddingLeft} · ` +
      `气泡 ${wideChat.userBubble.maxWidth} · 工具卡 ${wideChat.tool?.radius ?? '—'} · 连接卡 ${wideConnect.card.padding}`,
  );
  checkWide({ list: wideList, chat: wideChat, connect: wideConnect });
  await shoot(wide, '14-wide-1280-connect.png');
  await wide.send('Page.close');

  const failed = runner.summary('narrow content parity (390 / 1280)');
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  if (cdp) cdp.close();
  if (chrome) await stopChrome(chrome);
  if (server) server.close();
}
