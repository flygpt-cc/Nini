#!/usr/bin/env node
/**
 * `classic-render` tests: view → DrawOp[] (pure data) and pointer → hit target.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  HUD_HEIGHT,
  fitViewport,
  hitTest,
  hudButtons,
  playfield,
  render,
  themeFor,
  toLogical,
} from '../src/render/index.ts';

const hud = (over = {}) => ({
  title: '扫雷',
  paused: false,
  canUndo: false,
  canHint: false,
  score: 12,
  timeText: '01:23',
  ...over,
});

const opts = (over = {}) => ({ width: 360, height: 640, family: 'puzzle', hud: hud(), ...over });

test('render is deterministic, draws HUD first and covers the whole viewport', () => {
  const view = { kind: 'grid', cols: 3, rows: 3, cells: Array.from({ length: 9 }, (_, i) => ({ text: String(i) })) };
  const a = render(view, opts());
  const b = render(view, opts());
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a[0].kind, 'rect');
  assert.equal(a[0].w, 360);
  assert.equal(a[0].h, 640);
  assert.equal(a[0].fill, themeFor('puzzle').bg);
  // HUD strip uses the fixed height and the right palette.
  assert.equal(a[1].h, HUD_HEIGHT);
  assert.equal(a[1].fill, themeFor('puzzle').panel);
  assert.deepEqual(playfield(360, 640), { x: 0, y: HUD_HEIGHT, w: 360, h: 640 - HUD_HEIGHT });
});

test('HUD: buttons shrink to the available set and hitTest maps a pointer to a command', () => {
  const base = hudButtons(360, hud());
  assert.deepEqual(base.map((b) => b.command), ['pause', 'restart', 'share', 'exit']);
  assert.deepEqual(hudButtons(360, hud({ paused: true })).map((b) => b.command), ['resume', 'restart', 'share', 'exit']);
  const rich = hudButtons(360, hud({ canUndo: true, canHint: true }));
  assert.deepEqual(rich.map((b) => b.command), ['pause', 'undo', 'hint', 'restart', 'share', 'exit']);
  // Buttons never overlap and stay inside the viewport.
  for (let i = 1; i < rich.length; i += 1) {
    assert.ok(rich[i].rect.x + rich[i].rect.w <= rich[i - 1].rect.x);
  }
  assert.ok(rich[rich.length - 1].rect.x >= 0);

  const ops = render({ kind: 'text', lines: [] }, opts({ hud: hud({ canUndo: true, canHint: true }) }));
  for (const b of rich) {
    const hit = hitTest(ops, b.rect.x + b.rect.w / 2, b.rect.y + b.rect.h / 2);
    assert.deepEqual(hit && hit.target, { kind: 'hud', command: b.command });
  }
  // The playfield under the HUD is not a HUD hit.
  const below = hitTest(ops, 180, HUD_HEIGHT + 2);
  assert.ok(below === null || below.target.kind !== 'hud');
});

test('grid: every cell carries a rect hit and hitTest returns its index', () => {
  const cells = Array.from({ length: 12 }, (_, i) => ({ text: i < 3 ? String(i) : '' }));
  const view = { kind: 'grid', cols: 4, rows: 3, cells, highlight: [1] };
  const ops = render(view, opts({ family: 'puzzle' }));
  const hits = ops.filter((o) => o.kind === 'rect' && o.hit && o.hit.kind === 'cell');
  assert.equal(hits.length, 12);
  for (const op of hits) {
    const hit = hitTest(ops, op.x + op.w / 2, op.y + op.h / 2);
    assert.equal(hit.target.kind, 'cell');
    assert.equal(hit.target.index, op.hit.index);
  }
  // Cells are square, inside the playfield, and laid out row-major.
  assert.equal(hits[0].w, hits[0].h);
  assert.ok(hits[0].y >= HUD_HEIGHT);
  assert.ok(hits[1].x > hits[0].x, 'index 1 is the next column');
  assert.equal(hits[1].y, hits[0].y);
  assert.equal(hits[4].x, hits[0].x, 'index 4 starts the next row (cols=4)');
  assert.ok(hits[4].y > hits[0].y);
  assert.ok(ops.some((o) => o.kind === 'text' && o.text === '2'), 'cell text rendered');
  assert.equal(hits[0].hit.index, 0);
  assert.equal(hits[11].hit.index, 11);
});

test('board: intersections map to (x, y) and pieces/highlights are drawn', () => {
  const view = {
    kind: 'board',
    cols: 5,
    rows: 5,
    pieces: [{ x: 2, y: 2, color: '#111', text: 'X' }],
    highlights: [{ x: 1, y: 1 }],
    lastMove: { x: 2, y: 2 },
  };
  const ops = render(view, opts({ family: 'board' }));
  const lines = ops.filter((o) => o.kind === 'line');
  assert.equal(lines.length, 10, '5 rows + 5 columns');
  assert.equal(lines[0].color, themeFor('board').gridLine);
  const circles = ops.filter((o) => o.kind === 'circle');
  assert.equal(circles.length, 2, 'one highlight + one piece');
  assert.equal(circles[1].fill, '#111');
  const hits = ops.filter((o) => o.kind === 'rect' && o.hit && o.hit.kind === 'board');
  assert.equal(hits.length, 25);
  const centre = hits.find((h) => h.hit.x === 2 && h.hit.y === 2);
  const hit = hitTest(ops, centre.x + centre.w / 2, centre.y + centre.h / 2);
  assert.deepEqual(hit.target, { kind: 'board', x: 2, y: 2 });
});

test('board: a palette key as piece colour resolves to the theme colour', () => {
  const p = themeFor('board');
  const ops = render({ kind: 'board', cols: 3, rows: 3, pieces: [{ x: 0, y: 0, color: 'pieceB', text: 'O' }] }, opts({ family: 'board' }));
  const piece = ops.find((o) => o.kind === 'circle' && o.fill === p.pieceB);
  assert.ok(piece, 'pieceB resolves to the palette colour');
  const raw = render({ kind: 'board', cols: 3, rows: 3, pieces: [{ x: 0, y: 0, color: '#123456' }] }, opts({ family: 'board' }));
  assert.ok(raw.some((o) => o.kind === 'circle' && o.fill === '#123456'), 'a raw CSS colour passes through');
});

test('cards: face-up cards show rank+suit, face-down show a back, hits carry pile+id', () => {
  const view = {
    kind: 'cards',
    piles: [
      { id: 'stock', slot: 'stock', cards: [{ id: 'h1', faceUp: false }, { id: 'h2', faceUp: false }] },
      { id: 'hand', slot: 'hand', cards: [{ id: 'c1', rank: 'A', suit: '♠', faceUp: true, selected: true }] },
    ],
  };
  const ops = render(view, opts({ family: 'cards' }));
  const p = themeFor('cards');
  const faceUp = ops.find((o) => o.kind === 'text' && o.text === 'A♠');
  assert.ok(faceUp);
  assert.ok(ops.some((o) => o.kind === 'rect' && o.fill === p.cardBack));
  assert.ok(ops.some((o) => o.kind === 'rect' && o.fill === p.card && o.stroke === p.accent), 'selected card keeps the accent border');
  const hits = ops.filter((o) => o.kind === 'rect' && o.hit && o.hit.kind === 'card');
  assert.equal(hits.length, 3);
  const hand = hits.find((h) => h.hit.id === 'c1');
  assert.deepEqual(hitTest(ops, hand.x + hand.w / 2, hand.y + hand.h / 2).target, { kind: 'card', pile: 1, id: 'c1' });
});

test('free: sprites scale into the playfield, circles for round shapes, hits by index', () => {
  const view = {
    kind: 'free',
    width: 300,
    height: 400,
    sprites: [
      { id: 'ball', shape: 'circle', x: 150, y: 200, w: 20, h: 20, color: '#f00' },
      { id: 'paddle', shape: 'paddle', x: 100, y: 380, w: 100, h: 12 },
      { id: 'score', shape: 'rect', x: 10, y: 10, w: 60, h: 20, text: '42' },
    ],
  };
  const ops = render(view, opts({ family: 'arcade' }));
  assert.ok(ops.some((o) => o.kind === 'circle' && o.fill === '#f00'));
  assert.ok(ops.some((o) => o.kind === 'text' && o.text === '42'));
  const hits = ops.filter((o) => o.kind === 'rect' && o.hit && o.hit.kind === 'sprite');
  assert.equal(hits.length, 3);
  assert.deepEqual(hitTest(ops, hits[0].x + hits[0].w / 2, hits[0].y + hits[0].h / 2).target, { kind: 'sprite', index: 0 });
  assert.deepEqual(hitTest(ops, hits[2].x + hits[2].w / 2, hits[2].y + hits[2].h / 2).target, { kind: 'sprite', index: 2 });
});

test('text: lines are hits, the cursor line is highlighted, states colour the text', () => {
  const view = {
    kind: 'text',
    lines: [
      { text: 'CRANE', state: 'good' },
      { text: 'SLATE', state: 'bad' },
      { text: 'xxxxx', state: 'hint' },
    ],
    cursor: 1,
  };
  const ops = render(view, opts({ family: 'word' }));
  const p = themeFor('word');
  assert.ok(ops.some((o) => o.kind === 'text' && o.text === 'CRANE' && o.color === p.ok));
  assert.ok(ops.some((o) => o.kind === 'text' && o.text === 'SLATE' && o.color === p.danger));
  assert.ok(ops.some((o) => o.kind === 'text' && o.text === 'xxxxx' && o.color === p.accent));
  const hits = ops.filter((o) => o.kind === 'rect' && o.hit && o.hit.kind === 'text');
  assert.equal(hits.length, 3);
  assert.equal(hits[1].fill, p.accentSoft, 'cursor line highlighted');
  assert.deepEqual(hitTest(ops, hits[2].x + 10, hits[2].y + hits[2].h / 2).target, { kind: 'text', index: 2 });
});

test('paused: an overlay covers the playfield and says so', () => {
  const ops = render({ kind: 'text', lines: [{ text: 'hi' }] }, opts({ hud: hud({ paused: true }) }));
  const overlay = ops.find((o) => o.kind === 'rect' && o.alpha === 0.72);
  assert.ok(overlay);
  assert.equal(overlay.y, HUD_HEIGHT);
  assert.equal(overlay.h, 640 - HUD_HEIGHT);
  assert.ok(ops.some((o) => o.kind === 'text' && o.text === '已暂停'));
  // The resume button is the one that un-pauses.
  assert.ok(hudButtons(360, hud({ paused: true })).some((b) => b.command === 'resume'));
});

test('viewport scaling round-trips and keeps the aspect ratio', () => {
  const f = fitViewport(360, 640, 720, 1280);
  assert.equal(f.scale, 2);
  assert.equal(f.offsetX, 0);
  assert.equal(f.offsetY, 0);
  const narrow = fitViewport(360, 640, 1080, 640);
  assert.equal(narrow.scale, 1);
  assert.equal(narrow.offsetX, (1080 - 360) / 2);
  const back = toLogical(360, 640, 1080, 640, 540, 320);
  assert.deepEqual(back, { x: 180, y: 320 });
  assert.throws(() => fitViewport(0, 640, 100, 100), RangeError);
  assert.throws(() => toLogical(360, 640, 0, 0, 0, 0), RangeError);
});

test('render.ts stays pure: no session/storage import, no DOM or timers', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/render/render.ts', import.meta.url)), 'utf8');
  for (const forbidden of ['session', 'storage', 'document', 'window', 'requestAnimationFrame', 'Date.now', 'Math.random', 'fetch']) {
    assert.equal(src.includes(forbidden), false, `render.ts must not reference ${forbidden}`);
  }
});
