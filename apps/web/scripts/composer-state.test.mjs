#!/usr/bin/env node
/**
 * Composer visual-state ladder + stylesheet contract (no browser).
 *
 *   node apps/web/scripts/composer-state.test.mjs
 *
 * `src/lib/composerState.ts` is dependency-free TypeScript (node type
 * stripping imports it directly). Pinned here:
 *
 *   1. the ladder is idle → focus → has-text → running, offline wins;
 *   2. an empty draft keeps Send dim, a draft fills it, a refused send stays
 *      dim even with text;
 *   3. while a turn runs the filled slot is `stop` (send steps back);
 *   4. `index.css` carries the anatomy the design froze — surface, one closed
 *      indigo edge (no left rail), a focus ring + halo, a 2.4s running breath,
 *      80ms badge fade, 36px square, no glow on the textarea, and a
 *      reduced-motion escape hatch.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const libDir = path.join(webDir, 'src', 'lib');

const { composerState, composerVisual } = await import(
  pathToFileURL(path.join(libDir, 'composerState.ts')).href
);

const css = readFileSync(path.join(webDir, 'src', 'index.css'), 'utf8');

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

test('state ladder: offline wins, running beats a draft, draft beats focus', () => {
  assert.equal(composerState({}), 'idle');
  assert.equal(composerState({ focused: true }), 'focus');
  assert.equal(composerState({ focused: true, hasText: true }), 'has-text');
  assert.equal(composerState({ hasText: true, running: true }), 'running');
  assert.equal(composerState({ running: true, offline: true }), 'offline');
});

test('empty draft → dim send, real draft → filled send', () => {
  assert.equal(composerVisual({}).sendTone, 'dim');
  assert.equal(composerVisual({ focused: true }).sendTone, 'dim');
  assert.equal(composerVisual({ hasText: true }).sendTone, 'filled');
  assert.equal(composerVisual({ hasText: true, focused: true }).sendTone, 'filled');
  assert.equal(composerVisual({ hasText: true, offline: true }).sendTone, 'dim');
});

test('a draft that cannot be sent does not promise a filled button', () => {
  assert.equal(composerVisual({ hasText: true, sendable: false }).sendTone, 'dim');
});

test('running hands the filled slot to stop and steps send back to dim', () => {
  const visual = composerVisual({ hasText: true, running: true });
  assert.equal(visual.state, 'running');
  assert.equal(visual.primary, 'stop');
  assert.equal(visual.sendTone, 'dim');
  assert.equal(composerVisual({ hasText: true }).primary, 'send');
});

test('surface: raised-2 + sheen, one 1px closed border, 22px dock radius', () => {
  const composer = rule('.composer');
  // 2026-12-07（第二轮设计）：输入区是一张悬浮卡 —— 底色之上叠一层 2–3% 的
  // 纵向高光，四边一条 1px 描边，圆角走 --dock-radius（22px）。
  assert.match(composer, /background:\s*var\(--dock-sheen\), var\(--bg-raised-2\)/);
  assert.match(composer, /border:\s*1px solid var\(--border\)/);
  assert.match(composer, /border-radius:\s*var\(--dock-radius\)/);
  // 阴影同样走变量（两层的定义在 :root，由 dock.test.mjs 钉住）。
  assert.match(composer, /box-shadow:\s*var\(--dock-shadow\)/);
});

test('no left rail: neither the DOM span nor its CSS survives', () => {
  const composer = readFileSync(path.join(webDir, 'src', 'components', 'Composer.tsx'), 'utf8');
  // 2026-12-08：左侧竖线整条删掉，改成「一圈」边框。
  assert.doesNotMatch(composer, /composer-rail/);
  assert.doesNotMatch(css, /composer-rail/);
  assert.doesNotMatch(css, /composer-rail-pulse/);
});

test('one closed edge: idle border, indigo on focus / draft / running, line offline', () => {
  assert.match(rule('.composer'), /border:\s*1px solid var\(--border\)/);
  // 三条激活态共享同一条 1px indigo 边框（不再是只改底边）。
  const lit = css.match(
    /\.composer\[data-state='focus'\],\s*\n\.composer\[data-state='has-text'\],\s*\n\.composer\[data-state='running'\] \{([^}]*)\}/,
  );
  assert.ok(lit, 'focus / has-text / running must share the indigo edge rule');
  assert.match(lit[1], /border-color:\s*var\(--indigo\)/);
  assert.doesNotMatch(lit[1], /border-bottom-color/, '不能只改底边');
  assert.match(rule(".composer[data-state='offline']"), /border-color:\s*var\(--line\)/);
});

test('focus adds the ring + halo without eating the dock shadow; draft only recolours', () => {
  const focus = rule(".composer:focus-within:not([data-state='offline'])");
  assert.match(focus, /0 0 0 2px var\(--indigo-dim\)/);
  assert.match(focus, /0 0 22px -8px var\(--indigo\)/);
  assert.match(focus, /var\(--dock-shadow\)/);
  // 有草稿：只靠 indigo 边框那一条规则，不发光、不加动画。
  const lit = css.match(
    /\.composer\[data-state='focus'\],\s*\n\.composer\[data-state='has-text'\],\s*\n\.composer\[data-state='running'\] \{([^}]*)\}/,
  );
  assert.ok(lit, 'focus / has-text / running must share the indigo edge rule');
  assert.doesNotMatch(lit[1], /box-shadow|animation/);
  assert.doesNotMatch(css, /\.composer\[data-state='has-text'\] \{[^}]*box-shadow/);
});

test('running breathes the pseudo-element halo every 2.4s and freezes under reduced motion', () => {
  const pseudo = rule(".composer[data-state='running']::before");
  assert.match(pseudo, /animation:\s*composer-edge-breathe 2\.4s ease-in-out infinite/);
  assert.match(
    pseudo,
    /box-shadow:\s*0 0 26px -6px color-mix\(in srgb, var\(--indigo\) 24%, transparent\)/,
  );
  // 新 keyframe：只动 opacity（2026-12-24 从 box-shadow 改为合成器友好的 opacity）。
  const at = css.indexOf('@keyframes composer-edge-breathe');
  assert.ok(at > 0, '缺 composer-edge-breathe（必须是新名字，不复用 rail 的）');
  const open = css.indexOf('{', at);
  let depth = 0;
  let end = open;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = css.slice(open + 1, end);
  assert.match(body, /opacity:\s*0\.45/);
  assert.match(body, /opacity:\s*1\b/);
  assert.doesNotMatch(body, /box-shadow|border|transform|background/, '呼吸只动 opacity');
  // 卡片本体保留静态外环 + 阴影，不在每帧重绘。
  const running = /\n\.composer\[data-state='running'\] \{\n\s*(box-shadow:[^}]*)\n\}/.exec(css);
  assert.ok(running, 'missing static running card shadow');
  assert.match(running[1], /0 0 0 2px var\(--indigo-dim\)/);
  assert.match(running[1], /var\(--dock-shadow\)/);
  assert.doesNotMatch(running[1], /animation:/);

  const reduced = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.composer\[data-state='running'\] \{\s*animation:\s*none/);
  assert.match(reduced, /\.composer\[data-state='running'\]::before \{\s*animation:\s*none/);
  assert.doesNotMatch(reduced, /composer-edge-breathe/, 'reduced motion 块里不能再引用该动画');
});

test('send is a 32px circle inside a 44px hit box, with a dim / filled / stop ladder', () => {
  // 2026-12-13 T835：宽窄同一套机制 —— 盒 = 命中区（44），视觉圆 32 由 `::after` 画。
  const send = rule('.composer .composer-send');
  assert.match(send, /width:\s*44px/);
  assert.match(send, /height:\s*44px/);
  assert.match(send, /border-radius:\s*8px/, '44 盒的命中形状是方形（hitSlop）');
  const ring = rule('.composer .composer-send::after');
  assert.match(ring, /width:\s*32px/);
  assert.match(ring, /height:\s*32px/);
  assert.match(ring, /border-radius:\s*50%/);
  // 三态画在圆上（盒子透明无边）。
  assert.match(
    rule(".composer .composer-send[data-tone='dim']::after"),
    /border-color:\s*var\(--border\)/,
  );
  assert.match(
    rule(".composer .composer-send[data-tone='filled']::after"),
    /background:\s*var\(--indigo\)/,
  );
  assert.match(
    rule(".composer .composer-send[data-tone='stop']::after"),
    /background:\s*var\(--err\)/,
  );
  // 实底上是白色箭头；盒本身不许再有底色/描边（否则 44 的方块会露出来）。
  assert.match(rule(".composer .composer-send[data-tone='filled']"), /color:\s*#ffffff/);
  assert.match(send, /background:\s*none/);
  assert.match(send, /border:\s*0/);
  // The editable line owns no box: no ring, no glow on focus.
  assert.match(rule('.composer textarea:focus'), /box-shadow:\s*none/);
  assert.match(rule('.composer textarea'), /border:\s*0/);
});

test('badge fades in 80ms; the always-on hint line is gone', () => {
  assert.match(rule('@keyframes composer-badge-in'), /opacity:\s*0/);
  assert.match(css, /animation:\s*composer-badge-in 80ms/);
  // 2026-12-07：常驻键盘提示整行删除，CSS 里不再有这些选择器。
  assert.doesNotMatch(css, /\.composer-hint-compact/);
  assert.doesNotMatch(css, /\.composer-hint\b/);
  assert.doesNotMatch(css, /\.composer-label/);
});

test('placeholder copy is short and readable; no label row', () => {
  // 输入框只剩一个短 placeholder（中英），禁用态那句仍由 Composer 拼。
  assert.match(css, /\.composer textarea::placeholder \{[^}]*color:\s*var\(--text-muted\)/);
  // 运行中的唯一键盘提示贴在 Stop 旁，11px 弱化。
  const stopHint = rule('.composer-stop-hint');
  assert.match(stopHint, /font-size:\s*11px/);
  assert.match(stopHint, /color:\s*var\(--text-muted\)/);
});
