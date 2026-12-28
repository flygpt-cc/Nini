#!/usr/bin/env node
/**
 * Running-state emphasis (design §4) — source + stylesheet guard, no browser.
 *
 *   node apps/web/scripts/running-motion.test.mjs
 *
 * 用户反馈（2026-12-07）：「进行中的标记各端能通过动效和突出颜色，凸显出来吗」。
 * §4 的色早就有了（running = brand/indigo、waiting = faint、failed = error），
 * 缺的是动效 —— 静态下「进行中」和「已完成」看不出差别。本文件把三端同义的规格
 * 钉在 Web 侧：
 *
 *   1. 只有一种 keyframes：`run-breathe`，1.2s ease-in-out infinite，
 *      opacity 1 → 0.45，颜色走 `var(--accent)`；
 *   2. 五处、且只有五处带运行标 —— run 摘要行的「N 进行中」、`⇉` 子代理 tail 行
 *      （running > 0）、`▣` 后台任务 tail 行（running > 0）、左下角运行浮标的
 *      主回合运行分段（T1382，非子代理/后台任务也亮）、steer 芯片 pending/inflight；
 *   3. `failed` / `denied` / `done` 不加动效（失败红保持静态，别抢戏）；
 *   4. `prefers-reduced-motion: reduce` 下同一选择器 `animation: none`，但**保留**
 *      brand 色与 600 字重（不退回和 done 一样的灰）。
 *
 * 渲染结果由 `scripts/e2e-running-motion.mjs` 在真浏览器里复核（computed
 * animationName / color），这里只看源码与样式表。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const read = (...segments) => readFileSync(path.join(webDir, 'src', ...segments), 'utf8');

const chatView = read('components', 'ChatView.tsx');
const runningTasks = read('components', 'RunningTasks.tsx');
const steerChip = read('components', 'SteerChip.tsx');
const css = read('index.css');

const REDUCED = '@media (prefers-reduced-motion: reduce)';

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

/** Brace-balanced body of one CSS block (keyframes nest rules inside). */
function block(selector) {
  const at = css.indexOf(selector);
  assert.ok(at >= 0, `missing block: ${selector}`);
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced block: ${selector}`);
}

/** `source` around `needle`, wide enough to hold one JSX element. */
function around(source, needle, after = 420) {
  const at = source.indexOf(needle);
  assert.ok(at >= 0, `missing source text: ${needle}`);
  return source.slice(Math.max(0, at - 220), at + after);
}

/* ------------------------------------------------------- 1. the keyframes */

test('one keyframes only: run-breathe 1.2s breath, brand dot', () => {
  const keyframes = block('@keyframes run-breathe');
  assert.match(keyframes, /0%,\s*\n?\s*100%\s*\{[\s\S]*?opacity:\s*1/);
  assert.match(keyframes, /50%\s*\{\s*opacity:\s*0\.45/);

  const dot = rule('.run-dot');
  assert.match(dot, /animation:\s*run-breathe 1\.2s ease-in-out infinite/);
  assert.match(dot, /color:\s*var\(--accent\)/);

  // Only the dot breathes: no second `animation:` consumer of this keyframes,
  // so `failed` / `denied` / `done` cannot silently pick motion up.
  assert.equal((css.match(/animation:\s*run-breathe/g) ?? []).length, 1);
});

test('failed stays static red — the summary already carries its number', () => {
  assert.doesNotMatch(rule('.tool-run-failed'), /animation/);
  assert.doesNotMatch(rule('.turn-error-icon'), /animation/);
  assert.doesNotMatch(
    css.slice(css.indexOf(".steer-chip[data-steer-state='consumed']")),
    /^\s*animation/,
  );
});

/* ------------------------------------------------- 2. the five touchpoints */

test('1/5 run summary: `N 进行中` is a running state with the breathing dot', () => {
  const span = around(chatView, 'className="tool-run-active"');
  assert.match(span, /data-state="running"/);
  assert.match(span, /className="run-dot"/);

  const segment = rule('.tool-run-active');
  assert.match(segment, /color:\s*var\(--accent-text\)/);
  assert.match(segment, /font-weight:\s*600/);
});

test('2/5 subagent tail row: dot + brand only while running > 0', () => {
  const label = around(chatView, 'data-state="subagent_running"');
  assert.match(label, /data-running=\{block\.running > 0 \? '1' : '0'\}/);
  assert.match(label, /\{block\.running > 0 && \(/);
  assert.match(label, /className="run-dot"/);
});

test('3/5 background tail row: same rule, running > 0 only', () => {
  const label = around(chatView, 'data-state="background_running"');
  assert.match(label, /data-running=\{block\.running > 0 \? '1' : '0'\}/);
  assert.match(label, /\{block\.running > 0 && \(/);
  assert.match(label, /className="run-dot"/);

  const tail = rule(".tail-label[data-running='1']");
  assert.match(tail, /color:\s*var\(--accent-text\)/);
  assert.match(tail, /font-weight:\s*600/);
});

test('4/5 live turn: the floating running badge segment breathes (no header stop/turn label)', () => {
  const badge = around(runningTasks, 'data-testid="running-badge"');
  assert.match(badge, /data-testid="running-badge"/);
  assert.match(badge, /data-running=\{turnLive \? '1' : '0'\}/);
  // The running segment borrows the one shared `.run-dot` breath.
  assert.match(
    runningTasks,
    /className=\{clsx\('running-badge-glyph', segment\.running && 'run-dot'\)\}/,
  );
  assert.match(runningTasks, /badgeSegments\(counts, turnLive\)/);
  // T1382: the removed header visuals stay removed — no Stop button, no
  // TurnStatus slogan, and no list-row dot.
  assert.doesNotMatch(chatView, /chat-stop-turn|data-chat-stop|TurnStatus/);
  const sessionsList = read('components', 'SessionList.tsx');
  assert.doesNotMatch(sessionsList, /dot-\$\{session\.status\}|dot, statusDotClass/);
});

test('5/5 steer chip: pending + inflight (`isPendingVisible`) get the dot', () => {
  const chip = around(steerChip, 'className="steer-chip"', 620);
  assert.match(steerChip, /const pending = isPendingVisible\(state\);/);
  assert.match(chip, /data-state=\{pending \? 'running' : undefined\}/);
  assert.match(chip, /\{pending && \(/);
  assert.match(chip, /className="run-dot"/);
  // Colour was already §8's: brand for pending/inflight, warn for queued,
  // faint for consumed/discarded. The breath must not replace it.
  assert.match(
    css,
    /\.steer-chip\[data-steer-state='pending'\],\s*\n\.steer-chip\[data-steer-state='inflight'\] \{[^}]*color:\s*var\(--brand/,
  );
});

/* ------------------------------------------------------- 3. reduced motion */

test('reduced motion kills the breath but keeps colour and weight', () => {
  const at = css.indexOf(REDUCED, css.indexOf('.run-dot'));
  assert.ok(at > 0, `${REDUCED} must follow the .run-dot rules`);
  const block = css.slice(at, at + 400);
  assert.match(block, /\.run-dot\s*\{[^}]*animation:\s*none/);
  assert.match(block, /\.run-dot\s*\{[^}]*opacity:\s*1/);
  // Nothing in the escape hatch recolours the marks back to muted/done grey.
  assert.doesNotMatch(block.slice(0, block.indexOf('}', block.indexOf('.run-dot'))), /color:/);
});
