#!/usr/bin/env node
/**
 * 触控目标 ≥44×44 且热区互不相交（T832，2026-12-13）。
 *
 *   node apps/web/scripts/e2e-touch-targets.mjs
 *   E2E_SKIP_BUILD=1 node apps/web/scripts/e2e-touch-targets.mjs
 *
 * 背景：`e2e-responsive.mjs` 量的是 `getBoundingClientRect()` —— 也就是**元素盒**，
 * 不是 `::after` 画出来的热区。上一版把 44 热区挂在透明伪元素上，手指点得到、盒子
 * 仍是 28 / 32，于是「复制」「＋」「↵」三条一直是红的。这里把修好之后的口径钉住：
 *
 *   1. 三个目标的可点区域 = 元素盒本身，**≥44×44**（`getBoundingClientRect`）；
 *   2. 视觉尺寸仍按文档口径：复制胶囊 38×19、`＋` 字形 10×15、发送圆 `::after` 32×32
 *      —— 盒子变大、画面不变，这一条同时守住「不许把图标画大来凑尺寸」；
 *   3. 三个热区**两两不相交**（尤其相邻的 `＋` 与 `↵`）：矩形相交面积必须为 0，
 *      也不许压到输入框（`＋` 右缘 = 输入左缘，`↵` 左缘离输入右缘 ≥1px）；
 *   4. 热区不被裁切、不被遮住：在每个盒子的「中心 + 四角内缩 2px」做
 *      `elementFromPoint`，必须命中按钮本身或它的子节点（`overflow: hidden` 祖先
 *      或上层元素会把这里判红）；
 *   5. 热区不越出容器：`＋` / `↵` 完整落在输入卡 border box 内，复制按钮完整落在
 *      消息列内；整页无横向溢出；
 *   6. 底部安全区（模拟 34px 刘海条）：卡片让开之后三者仍 ≥44、仍不相交。
 *   7. 单行代码块的 `.code-copy` 与文件预览弹窗里的「复制」（T838）：
 *      · 代码块在 ≥1024 只有 42.92 高，44 的热区不许下探出块（否则压住下一段），
 *        水平仍要 44；四角 + 中心点得到；
 *      · 弹窗（`overflow: hidden`）里那枚 44 热区：头部 43.59 高装不下居中的
 *        44 盒子，下沿 0.3px 探进 `.file-preview-body` 并被正文 `<pre>` 盖住 ——
 *        修前最下沿 0.75px 是死的；四角 + 最外沿都要点得到。
 *
 * 视口：390×844 / 430×932（手机，横屏档也在这里跑一遍），768×1024（平板，同一份
 * ≤900px 输入行规则），1024×768 / 1280×900（宽屏：触屏笔记本与小平板横屏就落在
 * 这一段 —— T835 把 ≥901px 的 `＋` 胶囊与 `↵` 圆也做成 44 盒 / 32 视觉）。
 * 宽屏另有一条反向断言：`＋` 仍在**输入右侧**（窄屏的 `order` 换位不得外泄）。
 *
 * 截图：`screenshots/touch-targets-390.png`（整屏）、
 * `-composer.png`（输入卡放大）、`-head.png`（消息头：复制按钮）。退出码 0 才算通过。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWeb,
  captureFailure,
  clickExpression,
  connectCdp,
  createRunner,
  freePort,
  log,
  makeMust,
  openPage,
  setterExpression,
  sleep,
  startChrome,
  startStaticServer,
} from './lib/e2e-harness.mjs';
import { screenshots } from './screenshot-out.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const OUT = screenshots(WEB_DIR);

/** App 侧的文档口径（`docs/brand/COMPOSER.md` § Send button / Image button）。 */
const HIT = 44;
const SEND_VISUAL = 32;
const COPY_PILL = { w: 38, h: 19 };
/**
 * The narrow-screen `＋` is a **15px/700 glyph with `line-height: 1`** — its
 * *typography*, not its ink box. The ink **width** of `＋` is the font's advance
 * (≈10px on macOS, ≈12.6px on a Linux CJK fallback), so pinning a width here
 * would pin one platform's font metrics and go red on the other. Height and the
 * declared type are what the design actually fixes.
 */
const PLUS_GLYPH = { fontSize: '15px', fontWeight: 700, height: 15, maxWidth: 20 };
const TOLERANCE = 0.5;
/**
 * T890 (option A — accepted, made explicit): a single-line `.md pre` is 42.92
 * tall at ≥1024 (padding 10+10 + border 1+1 + line 22.92). The 44×44 hit box is
 * clamped to the block (`max-height: 100%`), so its height is **42.92** —
 * short by 1.08px because the code block itself is shorter than 44, *not*
 * because the target overflows. We accept 42.9 as the minimum and spell the
 * threshold out here instead of hiding it behind `<= block`.
 */
const CODE_COPY_MIN_HEIGHT = 42.9;

const PHONES = [
  { width: 390, height: 844 },
  { width: 430, height: 932 },
];
const TABLET = { width: 768, height: 1024 };
/** 触屏笔记本 / 小平板横屏：≥901px，窄屏那条 `order` 规则不生效，但触控口径相同。 */
const WIDES = [
  { width: 1024, height: 768 },
  { width: 1280, height: 900 },
];

/**
 * One round trip: the three targets with their hit box, their **visual** box, the
 * punch-through probe on every corner, and the containers they must stay inside.
 */
const MEASURE = `(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height),
      right: round(r.right), bottom: round(r.bottom) };
  };
  const q = (sel) => document.querySelector(sel);
  const hits = (btn, el) => Boolean(el) && (el === btn || btn.contains(el));

  /** 中心 + 四角内缩 3px：任何一点落到别人身上，就说明热区被裁了或被盖了。
   *  内缩 3（不是 1）是因为盒子有 8px 圆角 —— 圆角外的像素本来就不属于这个控件。 */
  const punch = (btn) => {
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    const inset = 3;
    const points = [
      ['center', r.left + r.width / 2, r.top + r.height / 2],
      ['tl', r.left + inset, r.top + inset],
      ['tr', r.right - inset, r.top + inset],
      ['bl', r.left + inset, r.bottom - inset],
      ['br', r.right - inset, r.bottom - inset],
    ];
    return points.map(([side, x, y]) => {
      const el = document.elementFromPoint(x, y);
      return { side, ok: hits(btn, el), got: el ? (el.className || el.tagName) : null };
    });
  };

  const copy = q('.msg-copy');
  const attach = q('[data-composer-attach]');
  const send = q('[data-composer-send]');
  const turnActions = q('.msg-turn-actions');
  const scroll = q('.chat-scroll');
  const composer = q('.composer');
  const input = q('.composer textarea');
  const sendRing = send ? getComputedStyle(send, '::after') : null;
  const attachRing = attach ? getComputedStyle(attach, '::after') : null;

  return {
    viewport: { w: innerWidth, h: innerHeight },
    hoverNone: matchMedia('(hover: none)').matches,
    copy: { hit: box(copy), visual: box(copy && copy.querySelector('.copy-btn-visual')),
      opacity: copy ? getComputedStyle(copy).opacity : null,
      // 截图取景用消息头（行高由 44 的操作组决定，改造前后一格不动）；
      // 不用 copy.hit.y —— 它正好因为「盒子变高 12.5px」而合法地变了。
      head: box(copy && copy.closest('.msg-head')),
      punch: punch(copy) },
    attach: { hit: box(attach), visual: box(attach && attach.querySelector('.composer-attach-plus')),
      plus: (() => {
        const el = attach && attach.querySelector('.composer-attach-plus');
        if (!el) return null;
        const style = getComputedStyle(el);
        return {
          fontSize: style.fontSize,
          fontWeight: Number(style.fontWeight) || 0,
          lineHeight: style.lineHeight,
        };
      })(),
      // 宽屏胶囊是 ::after 画的（44 盒里的 32 高胶囊）；窄屏 content: none。
      ring: attachRing
        ? { w: attachRing.width, h: attachRing.height, content: attachRing.content }
        : null,
      punch: punch(attach) },
    send: { hit: box(send), visual: box(send && send.querySelector('.composer-send-glyph')),
      ring: sendRing ? { w: sendRing.width, h: sendRing.height } : null,
      punch: punch(send) },
    turnActions: box(turnActions),
    composer: box(composer),
    input: box(input),
    scroll: scroll
      ? { x: round(scroll.getBoundingClientRect().x), right: round(scroll.getBoundingClientRect().right) }
      : null,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
})()`;

/**
 * 单行代码块的 `.code-copy`（T838）：T832 把 `.copy-btn` 统一成 44×44，而 `.md pre`
 * 在 ≥1024 只有 42.92 高（上下 padding 10+10、border 1+1、行高 1.5×12.5 ≈ 22.92）。
 * 44 的盒子从块顶往下量，底部 1.08px 落到代码块外面（下一段 `<p>` 的上边距里）——
 * 手指按到的是「代码块之外」，视觉上也像压住下一行。修法是让热区高度跟随块
 * （`max-height: 100%`，块 ≥44 时仍是 44），**不是**把绝对定位的盒子直接溢出父级。
 *
 * 断言口径：① 热区上/下都不越出 `.code-block`，水平仍是 44；② 四角 + 中心点得到
 * （内缩 3px，与其余三个目标同口径）。
 */
const MEASURE_CODE = `(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height),
      right: round(r.right), bottom: round(r.bottom) };
  };
  const blocks = [...document.querySelectorAll('.code-block')]
    .filter((node) => node.querySelector('.code-copy'))
    .map((node) => ({ node, rect: node.getBoundingClientRect() }))
    .sort((a, b) => a.rect.height - b.rect.height);
  if (!blocks.length) return null;
  const { node, rect } = blocks[0];
  const btn = node.querySelector('.code-copy');
  const hit = btn.getBoundingClientRect();
  const inset = 3;
  const points = [
    ['center', hit.left + hit.width / 2, hit.top + hit.height / 2],
    ['tl', hit.left + inset, hit.top + inset],
    ['tr', hit.right - inset, hit.top + inset],
    ['bl', hit.left + inset, hit.bottom - inset],
    ['br', hit.right - inset, hit.bottom - inset],
  ];
  return {
    block: box(node),
    hit: box(btn),
    // 露出块外的像素：>0 就是热区越界（T838 修前在 1024/1280 是 1.08）。
    overflowAbove: round(rect.top - hit.top),
    overflowBelow: round(hit.bottom - rect.bottom),
    punch: points.map(([side, x, y]) => {
      const el = document.elementFromPoint(x, y);
      return { side, ok: Boolean(el) && (el === btn || btn.contains(el)),
        got: el ? (el.className || el.tagName) : null };
    }),
  };
})()`;

/**
 * 文件预览弹窗里的「复制」（T838）：`.file-preview-modal` 是 `overflow: hidden`
 * （裁在 padding box，也就是 border 内侧），头部 43.59 高装不下居中的 44 盒子：
 * 上沿 0.7px 越过裁切线（视觉上被裁，实测 `elementFromPoint` 在 90.1 仍返回按钮，
 * 不算命中死区），下沿 0.3px 探进 `.file-preview-body`，被正文的 `<pre>` 盖住 ——
 * 修前最下沿 0.75px 点不到（栈顶是 PRE，不是按钮）。
 *
 * 断言口径：① 四角（内缩 3px）+ 中心点得到；② 最外沿真的能被点到 —— 沿着
 * 上/下边缘每 0.25px 打一枪，量「第一枪打中之前有多少像素是死的」（`deadTop` /
 * `deadBottom`），修前 deadBottom ≈ 0.75、修后 0.25（0.25 是探针步长：盒子边界
 * 本身是半开区间，最后 0.25px 落在边界上不算死区，所以门槛取 ≤0.5）。
 */
const MEASURE_MODAL_COPY = `(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height),
      right: round(r.right), bottom: round(r.bottom) };
  };
  const modal = document.querySelector('[data-testid="file-preview"]');
  const head = modal && modal.querySelector('.file-preview-head');
  const btn = head && head.querySelector('.copy-btn');
  if (!modal || !btn) return null;
  const hit = btn.getBoundingClientRect();
  const hits = (el) => Boolean(el) && (el === btn || btn.contains(el));
  const probe = ([side, x, y]) => {
    const el = document.elementFromPoint(x, y);
    return { side, ok: hits(el), got: el ? (el.className || el.tagName) : null };
  };
  const inset = 3;
  const corners = [
    ['center', hit.left + hit.width / 2, hit.top + hit.height / 2],
    ['tl', hit.left + inset, hit.top + inset],
    ['tr', hit.right - inset, hit.top + inset],
    ['bl', hit.left + inset, hit.bottom - inset],
    ['br', hit.right - inset, hit.bottom - inset],
  ];
  // 0.25px 一枪往下 / 往上走，第一枪点中按钮之前的那段就是死区。
  const scan = (fromTop) => {
    const x = hit.left + hit.width / 2;
    for (let k = 0; k <= 12; k += 1) {
      const y = fromTop ? hit.top + k * 0.25 : hit.bottom - k * 0.25;
      if (hits(document.elementFromPoint(x, y))) return round(k * 0.25);
    }
    return null;
  };
  return {
    modal: box(modal),
    head: box(head),
    hit: box(btn),
    overflow: getComputedStyle(modal).overflow,
    clipMargin: getComputedStyle(modal).overflowClipMargin,
    deadTop: scan(true),
    deadBottom: scan(false),
    punch: corners.map(probe),
  };
})()`;

const near = (actual, want) => Math.abs(actual - want) <= TOLERANCE;

/** 相交面积（>0 即「热区打架」）；只挨着不算。 */
function overlap(a, b) {
  if (!a || !b) return null;
  const w = Math.min(a.right, b.right) - Math.max(a.x, b.x);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return ((Math.round(w * 100) / 100) * Math.round(h * 100)) / 100;
}

function inside(inner, outer) {
  if (!inner || !outer) return false;
  return (
    inner.x >= outer.x - 0.5 &&
    inner.y >= outer.y - 0.5 &&
    inner.right <= outer.right + 0.5 &&
    inner.bottom <= outer.bottom + 0.5
  );
}

const size = (b) => (b ? `${b.w}×${b.h}` : 'missing');

/** 三个目标的公共断言：≥44、视觉不变、互不相交、可穿透、不越界。
 *
 * `layout.plus` 区分两种 `＋`：
 *   · `glyph`  窄屏（≤900px）：视觉是一个 15/700 的 `+` 字形（10×15），胶囊文案下线；
 *   · `capsule` 宽屏（≥901px）：视觉是 `＋ ▧ 图片` 胶囊，44 盒里 32 高，由 `::after` 画
 *     （T835）—— 断言胶囊高度仍是 32，以及两段文案都还在。 */
function checkTargets(runner, label, m, layout = { plus: 'glyph' }) {
  const targets = [
    ['复制', m.copy],
    ['＋', m.attach],
    ['↵', m.send],
  ];

  for (const [name, target] of targets) {
    const hit = target.hit;
    runner.check(
      `${label}「${name}」可点区域 ≥44×44（量的是元素盒，不是伪元素）`,
      Boolean(hit) && hit.w >= HIT - TOLERANCE && hit.h >= HIT - TOLERANCE,
      size(hit),
    );
    runner.check(
      `${label}「${name}」热区四角 + 中心都点得到（没被裁切 / 没被盖住）`,
      Array.isArray(target.punch) && target.punch.every((p) => p.ok),
      JSON.stringify(target.punch),
    );
  }

  // 视觉尺寸：盒子变大，画面不变。
  runner.check(
    `${label}「复制」胶囊视觉仍是 38×19`,
    Boolean(m.copy.visual) &&
      near(m.copy.visual.w, COPY_PILL.w) &&
      near(m.copy.visual.h, COPY_PILL.h),
    size(m.copy.visual),
  );
  if (layout.plus === 'capsule') {
    runner.check(
      `${label}「＋」胶囊视觉仍是 32 高（由 ::after 画，没把胶囊拉高到 44）`,
      Boolean(m.attach.ring) &&
        m.attach.ring.content !== 'none' &&
        m.attach.ring.content !== 'normal' &&
        m.attach.ring.h === `${SEND_VISUAL}px`,
      JSON.stringify(m.attach.ring),
    );
  } else {
    // 断言**排版参数 + 行盒高度**，不量字形墨迹宽度：`＋` 的 advance 由字体决定
    // （macOS ≈10px、Linux CJK fallback ≈12.6px），量它等于把某一端的字体度量钉进
    // 断言。`line-height: 1` 让高度正好等于 font-size，字体无关；宽度只做上界。
    runner.check(
      `${label}「＋」视觉仍是 15px/700 的字形，行盒 15 高（没把图标画大）`,
      Boolean(m.attach.visual) &&
        m.attach.plus?.fontSize === PLUS_GLYPH.fontSize &&
        m.attach.plus?.fontWeight === PLUS_GLYPH.fontWeight &&
        near(m.attach.visual.h, PLUS_GLYPH.height) &&
        m.attach.visual.w <= PLUS_GLYPH.maxWidth,
      JSON.stringify({ visual: m.attach.visual, type: m.attach.plus }),
    );
  }
  runner.check(
    `${label}「↵」圆视觉仍是 32×32（由 ::after 画出的圆是 32，不是 44）`,
    Boolean(m.send.ring) &&
      m.send.ring.w === `${SEND_VISUAL}px` &&
      m.send.ring.h === `${SEND_VISUAL}px`,
    JSON.stringify(m.send.ring),
  );

  // 两两不相交 + 不压输入框。
  const pairs = [
    ['＋ ↔ ↵', m.attach.hit, m.send.hit],
    ['＋ ↔ 输入框', m.attach.hit, m.input],
    ['↵ ↔ 输入框', m.send.hit, m.input],
    ['复制 ↔ 消息操作组', m.copy.hit, m.turnActions],
  ];
  for (const [pair, a, b] of pairs) {
    runner.check(
      `${label} 热区不相交：${pair}`,
      overlap(a, b) === 0,
      `overlap=${overlap(a, b)} a=${JSON.stringify(a)} b=${JSON.stringify(b)}`,
    );
  }

  // 不越出容器。
  runner.check(
    `${label}「＋」「↵」热区完整落在输入卡内`,
    inside(m.attach.hit, m.composer) && inside(m.send.hit, m.composer),
    JSON.stringify({ composer: m.composer, attach: m.attach.hit, send: m.send.hit }),
  );
  runner.check(
    `${label}「复制」热区完整落在消息列内`,
    Boolean(m.scroll) &&
      m.copy.hit.x >= m.scroll.x - 0.5 &&
      m.copy.hit.right <= m.scroll.right + 0.5,
    JSON.stringify({ scroll: m.scroll, copy: m.copy.hit }),
  );
  runner.check(
    `${label} 输入卡里没有横向溢出`,
    m.docOverflow <= 1,
    `scrollWidth - clientWidth = ${m.docOverflow}`,
  );
}

/**
 * T838 ①：单行代码块的热区必须收在块里。
 * 依赖 CSS：`apps/web/src/index.css:3431` 的 `max-height: 100%`（注释在 :3430）
 * ——百分比相对 `.code-block` 的 padding box；那些断言会在这里变红，不是静默。
 */
function checkCodeCopy(runner, label, m) {
  if (!m) {
    runner.check(`${label} 单行代码块：找得到 .code-copy`, false, 'missing');
    return;
  }
  runner.check(
    `${label} 单行代码块：热区不越出代码块（块高 ${m.block.h}px，水平仍是 44，高度 ≥${CODE_COPY_MIN_HEIGHT}）`,
    m.overflowAbove <= TOLERANCE &&
      m.overflowBelow <= TOLERANCE &&
      m.hit.w >= HIT - TOLERANCE &&
      m.hit.h >= CODE_COPY_MIN_HEIGHT - 0.01,
    `block=${size(m.block)} hit=${size(m.hit)} overflowAbove=${m.overflowAbove} overflowBelow=${m.overflowBelow} minHeight=${CODE_COPY_MIN_HEIGHT}`,
  );
  runner.check(
    `${label} 单行代码块：热区四角 + 中心都点得到（没被下一段盖住）`,
    m.punch.every((p) => p.ok),
    JSON.stringify(m.punch),
  );
}

/**
 * T838 ②：文件预览弹窗里那枚 44 热区不许被 `overflow: hidden` 裁掉一条边。
 * 依赖 CSS：`apps/web/src/index.css:11854` 的 `z-index: 1`（注释在 :11853），
 * 头部整层压在 `.file-preview-body` 之上；在这之上加浮层要复核层叠。
 */
function checkModalCopy(runner, label, m) {
  if (!m) {
    runner.check(`${label} 文件预览弹窗：找得到「复制」热区`, false, 'missing');
    return;
  }
  runner.check(
    `${label} 文件预览弹窗：热区四角 + 中心都点得到`,
    m.punch.every((p) => p.ok),
    JSON.stringify(m.punch),
  );
  runner.check(
    `${label} 文件预览弹窗：热区最外沿点得到（上/下死区 ≤0.5px）`,
    m.deadTop !== null && m.deadBottom !== null && m.deadTop <= 0.5 && m.deadBottom <= 0.5,
    `deadTop=${m.deadTop} deadBottom=${m.deadBottom} hit=${size(m.hit)} ` +
      `head=${size(m.head)} overflow=${m.overflow} clipMargin=${m.clipMargin}`,
  );
}

/** 打开文件预览弹窗（点右侧面板的文件页签 → 第一行文件）。宽屏才有右侧面板。 */
async function openFilePreview(page, label) {
  const tab = await page.evaluate(`(() => {
    const el = document.querySelector('[data-panel-tab="files"]');
    if (el && !el.classList.contains('is-active')) el.click();
    return Boolean(el);
  })()`);
  if (!tab) throw new Error(`${label}：没有文件面板页签，打不开预览弹窗`);
  await sleep(500);
  const row = await page.evaluate(`(() => {
    const el = document.querySelector('.tree-row.is-file');
    if (el) el.click();
    return el ? el.textContent : null;
  })()`);
  if (!row) throw new Error(`${label}：文件树里没有文件行`);
  await sleep(700);
  return row;
}

async function closeFilePreview(page) {
  await page.evaluate(`(() => {
    const el = document.querySelector('[data-testid="file-preview-close"]');
    if (el) el.click();
    return Boolean(el);
  })()`);
  await page.waitFor(`!document.querySelector('[data-testid="file-preview"]')`, 5000);
  await sleep(200);
}

async function shoot(page, name, clip) {
  const { data } = await page.send('Page.captureScreenshot', {
    format: 'png',
    ...(clip ? { clip: { ...clip, scale: 2 } } : {}),
  });
  await writeFile(path.join(OUT, name), Buffer.from(data, 'base64'));
  log(`· 截图：screenshots/${name}`);
}

/** 打开 mock 控制台里那条有消息 + 代码块的会话，并收掉文件面板（状态要确定）。 */
async function openSession(page, must, label) {
  await must(`${label} 输入卡渲染`, `!!document.querySelector('.composer')`, 25000);
  await sleep(300);
  await page.evaluate(`(() => {
    const el = [...document.querySelectorAll('.session-item')]
      .find((node) => (node.textContent || '').includes('解释事件重放机制'));
    if (el) el.click();
    return Boolean(el);
  })()`);
  await must(
    `${label} 会话打开`,
    `document.querySelector('.chat-col')?.getBoundingClientRect().width > 100`,
    15000,
  );
  // 窄屏的文件/终端面板是抽屉状浮层；开着会盖住输入卡，先收掉。
  await page.evaluate(`(() => {
    const close = document.querySelector('.sheet-close');
    if (close && close.getBoundingClientRect().height > 0) close.click();
    return true;
  })()`);
  await sleep(200);
  await page.evaluate(`(() => {
    const scroll = document.querySelector('.chat-scroll');
    if (scroll) scroll.scrollTop = 0;
    return true;
  })()`);
  await sleep(250);
}

async function setViewport(page, { width, height }, mobile) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 2,
    mobile,
  });
}

/** **按真手机的输入特性量**：`hover: none` / `pointer: coarse` 才会让 `.msg-copy`
 *  常驻（桌面档是 hover 才出现）。CDP 的 `mobile: true` 不替我们翻这两个媒体特性，
 *  而且 `Page.navigate` 会重置 emulation —— 所以在导航之后再声明一次。 */
async function emulateTouchMedia(page) {
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.send('Emulation.setEmulatedMedia', {
    media: '',
    features: [
      { name: 'hover', value: 'none' },
      { name: 'pointer', value: 'coarse' },
    ],
  });
  // `.msg-copy` 带 120ms 的 opacity 过渡：等它走完再量，别抓中间值。
  await sleep(180);
}

async function trySafeArea(page, insets) {
  for (const params of [{ insets }, insets]) {
    try {
      await page.send('Emulation.setSafeAreaInsetsOverride', params);
      return true;
    } catch {
      /* 老 Chrome 没有这个命令：跳过安全区那一段，不算失败 */
    }
  }
  return false;
}

const main = async () => {
  if (!process.env.E2E_SKIP_BUILD) buildWeb({ webDir: WEB_DIR, repoRoot: REPO_ROOT });
  await mkdir(OUT, { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = await startStaticServer({ port, distDir: DIST });
  const chrome = await startChrome();
  const cdp = await connectCdp(chrome.wsUrl);
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 135;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  let sessionId = null;

  try {
    for (const viewport of [PHONES[0], PHONES[1], TABLET]) {
      const label = `${viewport.width}×${viewport.height}`;
      const page = await openPage(cdp, 'about:blank');
      sessionId = page.sessionId;
      await setViewport(page, viewport, viewport.width < 900);
      await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
      const must = makeMust(runner, page.waitFor);
      await openSession(page, must, label);
      // 媒体特性放在导航之后再声明一次：`Page.navigate` 会把 target 上的 emulation 重置。
      if (viewport.width < 900) await emulateTouchMedia(page);

      const m = await page.evaluate(MEASURE);
      if (!m) throw new Error(`${label}：读不到触控目标`);
      runner.check(
        `${label} 触屏腿命中 hover:none（能力探针）`,
        m.hoverNone === true,
        `hoverNone=${m.hoverNone}`,
      );
      log(
        `· ${label}：复制 ${size(m.copy.hit)} · ＋ ${size(m.attach.hit)} · ` +
          `↵ ${size(m.send.hit)} · 输入 ${size(m.input)} · 发送圆 ${m.send.ring?.w}` +
          ` · hover:none=${m.hoverNone} · 复制 opacity=${m.copy.opacity}`,
      );
      checkTargets(runner, label, m);

      // T838 ①：单行代码块（最矮的那一块）的热区不许下探出块。
      const codeCopy = await page.evaluate(MEASURE_CODE);
      if (codeCopy) {
        log(
          `· ${label} 单行代码块：block ${size(codeCopy.block)} · hit ${size(codeCopy.hit)}` +
            ` · overflowAbove=${codeCopy.overflowAbove} overflowBelow=${codeCopy.overflowBelow}`,
        );
      }
      checkCodeCopy(runner, label, codeCopy);

      if (viewport.width === PHONES[0].width) {
        // 复制按钮在 hover 有指针的设备上是「悬停才出现」；把指针挪上去，截图里才有胶囊。
        // 挪完重新量一次：截图的取景框必须跟着（hover 前后 DOM 一旦重排，旧的 y 会取偏）。
        let framed = m;
        if (m.copy.hit) {
          await page.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: Math.round(m.copy.hit.x + m.copy.hit.w / 2),
            y: Math.round(m.copy.hit.y + m.copy.hit.h / 2),
          });
          await sleep(220);
          framed = await page.evaluate(MEASURE);
        }
        await shoot(page, 'touch-targets-390.png');
        await shoot(page, 'touch-targets-390-composer.png', {
          x: Math.max(0, framed.composer.x - 8),
          y: Math.max(0, framed.composer.y - 8),
          width: Math.min(viewport.width, framed.composer.w + 16),
          height: Math.min(
            viewport.height - Math.max(0, framed.composer.y - 8),
            framed.composer.h + 16,
          ),
        });
        const headTop = Math.max(0, (framed.copy.head?.y ?? 0) - 12);
        await shoot(page, 'touch-targets-390-head.png', {
          x: 0,
          y: headTop,
          width: viewport.width,
          height: Math.min(viewport.height - headTop, 130),
        });
      }

      // 底部安全区：卡片要让开 34px，热区口径一格不动。
      if (viewport.width === PHONES[0].width) {
        const supported = await trySafeArea(page, { top: 0, left: 0, bottom: 34, right: 0 });
        if (supported) {
          await page.evaluate(`window.dispatchEvent(new Event('resize'))`);
          await sleep(300);
          const inset = await page.evaluate(MEASURE);
          checkTargets(runner, `${label} +34px 安全区`, inset);
          await shoot(page, 'touch-targets-390-safe-area.png');
        } else {
          log('· 这个 Chrome 不支持 setSafeAreaInsetsOverride，跳过安全区那一段');
        }
      }

      // 运行中（`■`）也量一次：stop 与 ＋ 同样要 44 且不相交。
      await page.evaluate(setterExpression('.composer textarea', '触控目标：运行态'));
      await page.evaluate(clickExpression('[data-composer-send]'));
      const running = await page.waitFor(`!!document.querySelector('[data-composer-stop]')`, 15000);
      if (running) {
        await sleep(250);
        const run = await page.evaluate(MEASURE);
        const stop = await page.evaluate(`(() => {
          const el = document.querySelector('[data-composer-stop]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
        })()`);
        runner.check(
          `${label} 运行态「■」也是 ≥44×44`,
          Boolean(stop) && stop.w >= HIT - TOLERANCE && stop.h >= HIT - TOLERANCE,
          size(stop),
        );
        runner.check(
          `${label} 运行态：＋ ↔ ■ 热区不相交`,
          overlap(run.attach.hit, stop) === 0,
          `overlap=${overlap(run.attach.hit, stop)}`,
        );
      }
      await page.send('Page.close');
    }

    // 宽屏（1024 / 1280）：触屏笔记本、小平板横屏落在这段。同一套触控口径，
    // 但 `＋` 是 `＋ ▧ 图片` 胶囊（视觉 32 高、由 ::after 画），不是窄屏那个字形。
    for (const viewport of WIDES) {
      const label = `${viewport.width}×${viewport.height}（宽屏）`;
      const page = await openPage(cdp, 'about:blank');
      sessionId = page.sessionId;
      await setViewport(page, viewport, false);
      await page.send('Page.navigate', { url: `${base}/?mock=1&lang=zh` });
      const must = makeMust(runner, page.waitFor);
      await openSession(page, must, label);

      // 宽屏「复制」是悬停才出现的：把指针挪到胶囊上再量（否则截图里没有它）。
      const before = await page.evaluate(MEASURE);
      if (before?.copy.hit) {
        await page.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(before.copy.hit.x + before.copy.hit.w / 2),
          y: Math.round(before.copy.hit.y + before.copy.hit.h / 2),
        });
        await sleep(220);
      }
      const m = await page.evaluate(MEASURE);
      if (!m) throw new Error(`${label}：读不到触控目标`);
      runner.check(
        `${label} 宽屏腿是鼠标模态（hover:none=false）`,
        m.hoverNone === false,
        `hoverNone=${m.hoverNone}`,
      );
      log(
        `· ${label}：复制 ${size(m.copy.hit)} · ＋ ${size(m.attach.hit)}（胶囊 ${JSON.stringify(
          m.attach.ring?.h,
        )}） · ↵ ${size(m.send.hit)}（圆 ${m.send.ring?.w}） · 输入 ${size(m.input)}` +
          ` · 复制 opacity=${m.copy.opacity}`,
      );
      checkTargets(runner, label, m, { plus: 'capsule' });

      // T838 ①：宽屏的代码块更矮（42.92），这一档正是修前红的那一格。
      const wideCode = await page.evaluate(MEASURE_CODE);
      if (wideCode) {
        log(
          `· ${label} 单行代码块：block ${size(wideCode.block)} · hit ${size(wideCode.hit)}` +
            ` · overflowAbove=${wideCode.overflowAbove} overflowBelow=${wideCode.overflowBelow}`,
        );
      }
      checkCodeCopy(runner, label, wideCode);

      // T838 ②：文件预览弹窗（居中 modal）里的「复制」热区——弹窗是
      // `overflow: hidden`，44 的盒子贴边时下沿被 body 的 `<pre>` 盖掉 0.75px。
      log(`· ${label} 打开预览：${await openFilePreview(page, label)}`);
      const modalCopy = await page.evaluate(MEASURE_MODAL_COPY);
      if (modalCopy) {
        log(
          `· ${label} 弹窗「复制」：hit ${size(modalCopy.hit)} · head ${size(modalCopy.head)}` +
            ` · deadTop=${modalCopy.deadTop} deadBottom=${modalCopy.deadBottom}` +
            ` · overflow=${modalCopy.overflow}`,
        );
      }
      checkModalCopy(runner, label, modalCopy);
      await closeFilePreview(page);

      // 反向断言：宽屏的 `＋` 仍在**输入右侧** —— 窄屏那条 `order: -1` 换位不许外泄，
      // 胶囊的两段文案（`▧` / 「图片」）也还在（窄屏才下线）。
      runner.check(
        `${label}「＋」仍在输入右侧（窄屏的 order 换位不外泄）`,
        Boolean(m.attach.hit) && m.attach.hit.x > m.input.right,
        JSON.stringify({ attachLeft: m.attach.hit?.x, inputRight: m.input?.right }),
      );

      if (viewport.width === WIDES[WIDES.length - 1].width) {
        await shoot(page, 'touch-targets-1280.png');
        await shoot(page, 'touch-targets-1280-composer.png', {
          x: Math.max(0, m.composer.x - 8),
          y: Math.max(0, m.composer.y - 8),
          width: Math.min(viewport.width, m.composer.w + 16),
          height: Math.min(viewport.height - Math.max(0, m.composer.y - 8), m.composer.h + 16),
        });

        // 运行态（`■`）在宽屏也是同一套：44 盒 / 32 圆，且不与 `＋` 相交。
        await page.evaluate(setterExpression('.composer textarea', '触控目标：运行态'));
        await page.evaluate(clickExpression('[data-composer-send]'));
        const running = await page.waitFor(
          `!!document.querySelector('[data-composer-stop]')`,
          15000,
        );
        if (running) {
          await sleep(250);
          const run = await page.evaluate(MEASURE);
          const stop = await page.evaluate(`(() => {
            const el = document.querySelector('[data-composer-stop]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
          })()`);
          runner.check(
            `${label} 运行态「■」也是 ≥44×44`,
            Boolean(stop) && stop.w >= HIT - TOLERANCE && stop.h >= HIT - TOLERANCE,
            size(stop),
          );
          runner.check(
            `${label} 运行态：＋ ↔ ■ 热区不相交`,
            overlap(run.attach.hit, stop) === 0,
            `overlap=${overlap(run.attach.hit, stop)}`,
          );
        }
      }
      await page.send('Page.close');
    }
  } catch (error) {
    runner.check('scenario', false, error instanceof Error ? error.message : String(error));
    if (sessionId) await captureFailure(cdp, sessionId);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    chrome?.proc?.kill('SIGTERM');
  }

  const failed = runner.summary('e2e-touch-targets');
  if (failed > 0) process.exitCode = 1;
};

main().catch((error) => {
  log(String(error));
  process.exitCode = 1;
});
