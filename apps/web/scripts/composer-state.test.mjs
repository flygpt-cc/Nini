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
 *   4. `index.css` carries the anatomy the design froze — surface, rail
 *      grow (120ms scaleY), 1.2s pulse, 80ms badge fade, 36px square, no glow
 *      focus ring, and a reduced-motion escape hatch.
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

test('rail: 2px, scaleY(0) → 1 in 120ms on focus, brand when lit', () => {
  const rail = rule('.composer-rail');
  assert.match(rail, /width:\s*2px/);
  assert.match(rail, /transform:\s*scaleY\(0\)/);
  assert.match(rail, /transform 120ms/);

  const lit = css.match(
    /\.composer:focus-within \.composer-rail,\s*\n\.composer\[data-state='has-text'\] \.composer-rail,\s*\n\.composer\[data-state='running'\] \.composer-rail \{([^}]*)\}/,
  );
  assert.ok(lit, 'focus / has-text / running must share the lit rail rule');
  assert.match(lit[1], /transform:\s*scaleY\(1\)/);
  assert.match(lit[1], /background:\s*var\(--indigo\)/);
});

test('running rail pulses once per 1.2s and freezes under reduced motion', () => {
  assert.match(
    css,
    /\.composer\[data-state='running'\] \.composer-rail \{\s*animation: composer-rail-pulse 1\.2s/,
  );
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\.composer\[data-state='running'\] \.composer-rail \{[\s\S]*?animation:\s*none/);
  assert.match(reduced, /opacity:\s*0\.7/);
});

test('send is a 32px circle with a dim / filled / stop ladder, no glow', () => {
  const send = rule('.composer .composer-send');
  assert.match(send, /width:\s*32px/);
  assert.match(send, /height:\s*32px/);
  assert.match(send, /border-radius:\s*50%/);
  assert.match(rule(".composer .composer-send[data-tone='dim']"), /background:\s*transparent/);
  assert.match(rule(".composer .composer-send[data-tone='filled']"), /background:\s*var\(--indigo\)/);
  assert.match(rule(".composer .composer-send[data-tone='stop']"), /background:\s*var\(--err\)/);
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
