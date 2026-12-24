#!/usr/bin/env node
/**
 * C100-113 打砖块 spec test: layout data, serve/steer, wall/paddle bounces,
 * brick hits, misses and lives, level clear, win, hint, view, replay and a
 * 2000-step fuzz.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashState } from '../../src/kernel/hash.ts';
import {
  BR_BRICK_SCORES,
  BR_BRICK_W,
  BR_BRICK_X0,
  BR_BRICK_Y0,
  BR_COLORS,
  BR_COLS,
  BR_LAYOUTS,
  BR_LIVES,
  BR_MIN_TICK_MS,
  BR_PADDLE_W,
  BR_ROWS,
  brCountBricks,
  brCreate,
  brHint,
  brLandingX,
  brLoadBricks,
  brOutcome,
  brReduce,
  brReplay,
  brTickMs,
  brView,
  breakout,
} from '../../src/index.ts';
import { runSpecSuite } from './_harness.mjs';

const create = (seed, difficulty = 2) => brCreate(seed, { mode: 'solo', difficulty });
const tick = (n = 0) => ({ kind: 'tick', tick: n });
const steer = (dir) => ({ kind: 'steer', dir });
const serve = { kind: 'serve' };
const at = (x, y) => y * BR_COLS + x;
const brickCells = (s) => s.bricks.filter((b) => b !== '').length;
const PADDLE_X = Math.floor((BR_COLS - BR_PADDLE_W) / 2);
const PADDLE_C = PADDLE_X + Math.floor((BR_PADDLE_W - 1) / 2);

test('create: 12x18 field, level 1 layout, a parked ball, three lives and difficulty timing', () => {
  const s = create(7);
  assert.equal(s.cols, BR_COLS);
  assert.equal(s.rows, BR_ROWS);
  assert.equal(s.bricks.length, BR_COLS * BR_ROWS);
  assert.equal(s.bricksLeft, 40);
  assert.equal(brickCells(s), 40);
  assert.equal(s.score, 0);
  assert.equal(s.lives, BR_LIVES);
  assert.equal(s.level, 1);
  assert.equal(s.status, 'playing');
  assert.equal(s.ready, true);
  assert.equal(s.ticks, 0);
  assert.equal(s.paddleX, PADDLE_X);
  assert.deepEqual(s.ball, { x: PADDLE_C, y: BR_ROWS - 2, dx: s.ball.dx, dy: -1 });
  assert.ok(s.ball.dx === 1 || s.ball.dx === -1);
  assert.equal(s.tickMs, brTickMs(2, 1));
  assert.equal(brTickMs(1, 1), 320);
  assert.equal(brTickMs(3, 1), 200);
  assert.equal(brTickMs(3, 20), BR_MIN_TICK_MS);
  assert.deepEqual(brCreate(7, { mode: 'solo', difficulty: 2 }), s, 'create is deterministic');
  assert.equal(brOutcome(s), null);
  assert.equal(breakout.meta.id, 'breakout');
  assert.equal(breakout.meta.family, 'arcade');
  const dirs = new Set(Array.from({ length: 16 }, (_, i) => create(i).ball.dx));
  assert.deepEqual([...dirs].sort(), [-1, 1], 'both serve directions occur across seeds');
});

test('layouts: every row is 10 wide, bricks stay inside the field, level sizes are 40/40/50', () => {
  for (const layout of BR_LAYOUTS) {
    assert.ok(layout.length >= 3 && layout.length <= 5);
    for (const row of layout) {
      assert.equal(row.length, BR_BRICK_W);
      assert.match(row, /^[12]+$/);
    }
  }
  const counts = BR_LAYOUTS.map((_, i) => brCountBricks(brLoadBricks(i + 1)));
  assert.deepEqual(counts, [40, 40, 50]);
  const l1 = brLoadBricks(1);
  for (let y = 0; y < BR_ROWS; y += 1) {
    for (let x = 0; x < BR_COLS; x += 1) {
      const inside =
        y >= BR_BRICK_Y0 && y < BR_BRICK_Y0 + 4 && x >= BR_BRICK_X0 && x < BR_BRICK_X0 + BR_BRICK_W;
      assert.equal(l1[at(x, y)] !== '', inside, `brick map mismatch at ${x},${y}`);
    }
  }
  assert.equal(l1.length, BR_COLS * BR_ROWS);
  assert.equal(brCountBricks(brLoadBricks(9)), 50, 'a level past the last layout clamps');
  assert.equal(brLoadBricks(2).filter((b) => b === '2').length, 20);
  assert.equal(brLoadBricks(1).filter((b) => b === '2').length, 0);
});

test('tick while ready: the clock advances, the ball stays parked and nothing is emitted', () => {
  const s = create(3);
  const step = brReduce(s, tick(0));
  assert.equal(step.invalid, undefined);
  assert.deepEqual(step.events, []);
  assert.equal(step.state.ticks, 1);
  assert.deepEqual(step.state.ball, s.ball);
  assert.equal(step.state.ready, true);
  assert.equal(step.state.lives, s.lives);
});

test('steer: one column per step, clamped at both walls, illegal at a wall, the parked ball rides along', () => {
  const s = create(5);
  const r = brReduce(s, steer(1));
  assert.equal(r.invalid, undefined);
  assert.equal(r.state.paddleX, PADDLE_X + 1);
  assert.deepEqual(r.events, [{ kind: 'steer', x: PADDLE_X + 1 }]);
  assert.equal(r.state.ball.x, PADDLE_C + 1, 'the parked ball follows the paddle');
  assert.equal(s.paddleX, PADDLE_X, 'reduce never mutates its input');
  assert.equal(brReduce(s, steer(-1)).state.paddleX, PADDLE_X - 1);

  let cur = s;
  for (let i = 0; i < BR_COLS; i += 1) {
    const step = brReduce(cur, steer(1));
    if (step.invalid) break;
    cur = step.state;
  }
  assert.equal(cur.paddleX, BR_COLS - BR_PADDLE_W);
  assert.equal(brReduce(cur, steer(1)).invalid, true, 'no room right');
  assert.deepEqual(brReduce(cur, steer(1)).state, cur);

  let left = s;
  for (let i = 0; i < BR_COLS; i += 1) {
    const step = brReduce(left, steer(-1));
    if (step.invalid) break;
    left = step.state;
  }
  assert.equal(left.paddleX, 0);
  assert.equal(brReduce(left, steer(-1)).invalid, true, 'no room left');

  assert.equal(brReduce(s, steer(0)).invalid, true, 'dir must be ±1');
  assert.equal(brReduce(s, steer(2)).invalid, true);

  // a live ball does not follow the paddle
  const live = { ...s, ready: false, ball: { x: 8, y: 8, dx: 1, dy: -1 } };
  const moved = brReduce(live, steer(1));
  assert.deepEqual(moved.state.ball, live.ball);
});

test('serve: launches the ball straight up once; a second serve is illegal', () => {
  const s = create(9);
  const step = brReduce(s, serve);
  assert.equal(step.invalid, undefined);
  assert.equal(step.state.ready, false);
  assert.equal(step.state.ball.dy, -1);
  assert.deepEqual(step.events, [{ kind: 'serve' }]);
  const again = brReduce(step.state, serve);
  assert.equal(again.invalid, true);
  assert.deepEqual(again.state, step.state);
  const moved = brReduce(step.state, tick(0));
  assert.equal(moved.state.ready, false);
  assert.equal(moved.state.ticks, s.ticks + 1);
  assert.notEqual(moved.state.ball.y, step.state.ball.y, 'the served ball moves on the next tick');
});

test('walls: the side walls and the ceiling flip the ball back inside the field', () => {
  const base = create(4);
  const live = (ball) => ({ ...base, ready: false, ball });
  const lw = brReduce(live({ x: 0, y: 8, dx: -1, dy: -1 }), tick(0));
  assert.equal(lw.state.ball.x, 0);
  assert.equal(lw.state.ball.dx, 1);
  assert.ok(lw.events.some((e) => e.kind === 'wall' && e.side === 'left'));
  const rw = brReduce(live({ x: BR_COLS - 1, y: 8, dx: 1, dy: -1 }), tick(0));
  assert.equal(rw.state.ball.x, BR_COLS - 1);
  assert.equal(rw.state.ball.dx, -1);
  assert.ok(rw.events.some((e) => e.kind === 'wall' && e.side === 'right'));
  const cw = brReduce(live({ x: 5, y: 0, dx: 1, dy: -1 }), tick(0));
  assert.equal(cw.state.ball.y, 0);
  assert.equal(cw.state.ball.dy, 1);
  assert.ok(cw.events.some((e) => e.kind === 'wall' && e.side === 'top'));
  for (const st of [lw.state.ball, rw.state.ball, cw.state.ball]) {
    assert.ok(st.x >= 0 && st.x < BR_COLS && st.y >= 0 && st.y < BR_ROWS, 'the ball stays on the field');
  }
});

test('paddle: a hit bounces up off the paddle top and the offset picks the exit angle', () => {
  const base = create(4);
  const live = (ball) => ({ ...base, ready: false, ball });
  const centre = brReduce(live({ x: PADDLE_C - 1, y: BR_ROWS - 2, dx: 1, dy: 1 }), tick(0));
  assert.equal(centre.state.ball.x, PADDLE_C);
  assert.equal(centre.state.ball.y, BR_ROWS - 2);
  assert.equal(centre.state.ball.dy, -1);
  assert.equal(centre.state.ball.dx, 1, 'a centre hit keeps the horizontal direction');
  assert.deepEqual(centre.events, [{ kind: 'paddle', off: 0 }]);

  const leftEdge = brReduce(live({ x: PADDLE_X - 1, y: BR_ROWS - 2, dx: 1, dy: 1 }), tick(0));
  assert.equal(leftEdge.state.ball.x, PADDLE_X);
  assert.equal(leftEdge.state.ball.dx, -1, 'a left-edge hit turns the ball left');
  assert.equal(leftEdge.state.ball.dy, -1);
  assert.deepEqual(leftEdge.events, [{ kind: 'paddle', off: -1 }]);

  const rightEdge = brReduce(
    live({ x: PADDLE_X + BR_PADDLE_W, y: BR_ROWS - 2, dx: -1, dy: 1 }),
    tick(0),
  );
  assert.equal(rightEdge.state.ball.x, PADDLE_X + BR_PADDLE_W - 1);
  assert.equal(rightEdge.state.ball.dx, 1, 'a right-edge hit turns the ball right');
  assert.equal(rightEdge.state.ball.dy, -1);
  assert.deepEqual(rightEdge.events, [{ kind: 'paddle', off: 1 }]);
});

test('bricks: a 1-brick falls for 10; a 2-brick pays 30 to crack and 10 to finish; the ball never enters a brick cell', () => {
  const base = create(6);
  const live = (patch) => ({ ...base, ready: false, ...patch });
  const s1 = live({ ball: { x: 4, y: 5, dx: 1, dy: -1 } });
  const hit = brReduce(s1, tick(0));
  assert.equal(hit.state.bricks[at(5, 4)], '', 'the brick is gone');
  assert.equal(hit.state.bricksLeft, 39);
  assert.equal(hit.state.score, BR_BRICK_SCORES['1']);
  assert.equal(hit.state.ball.x, 5);
  assert.equal(hit.state.ball.y, 5, 'the ball bounces back to the row it came from');
  assert.equal(hit.state.ball.dy, 1);
  assert.deepEqual(hit.events, [{ kind: 'brick', x: 5, y: 4, points: 10 }]);
  assert.equal(brickCells(hit.state), 39);

  const tough = [...base.bricks];
  tough[at(5, 4)] = '2';
  const s2 = live({ bricks: tough, ball: { x: 4, y: 5, dx: 1, dy: -1 } });
  const crack = brReduce(s2, tick(0));
  assert.equal(crack.state.bricks[at(5, 4)], '1');
  assert.equal(crack.state.bricksLeft, 40, 'a cracked brick still stands');
  assert.equal(crack.state.score, BR_BRICK_SCORES['2']);
  assert.equal(crack.state.ball.dy, 1);
  assert.equal(crack.state.ball.y, 5, 'a cracked brick still bounces the ball');
  assert.deepEqual(crack.events, [{ kind: 'crack', x: 5, y: 4, points: 30 }]);

  const s3 = live({ bricks: crack.state.bricks, score: crack.state.score, ball: { x: 4, y: 5, dx: 1, dy: -1 } });
  const fall = brReduce(s3, tick(0));
  assert.equal(fall.state.bricks[at(5, 4)], '');
  assert.equal(fall.state.bricksLeft, 39);
  assert.equal(fall.state.score, 40, '30 to crack + 10 to finish');
  assert.deepEqual(fall.events, [{ kind: 'brick', x: 5, y: 4, points: 10 }]);
  assert.equal(brickCells(fall.state), 39);
});

test('miss: a ball past the paddle costs a life and re-parks; three misses end the game', () => {
  const base = create(8);
  const away = {
    ...base,
    ready: false,
    paddleX: 0,
    ball: { x: 10, y: BR_ROWS - 2, dx: 1, dy: 1 },
  };
  const miss = brReduce(away, tick(0));
  assert.equal(miss.state.lives, BR_LIVES - 1);
  assert.equal(miss.state.ready, true);
  assert.deepEqual(miss.state.ball, { x: 1, y: BR_ROWS - 2, dx: 1, dy: -1 });
  assert.deepEqual(miss.events, [{ kind: 'miss', lives: BR_LIVES - 1 }]);
  assert.equal(brOutcome(miss.state), null);

  const last = { ...away, lives: 1 };
  const over = brReduce(last, tick(0));
  assert.equal(over.state.lives, 0);
  assert.equal(over.state.status, 'over');
  assert.equal(over.state.ball.y, BR_ROWS - 1);
  assert.deepEqual(
    over.events.map((e) => e.kind),
    ['miss', 'over'],
  );
  assert.deepEqual(brOutcome(over.state), {
    result: 'lose',
    score: 0,
    detail: 'down on level 1',
  });

  for (const action of [tick(0), steer(1), serve, steer(-1)]) {
    const step = brReduce(over.state, action);
    assert.equal(step.invalid, true, `${action.kind} is illegal after the game is over`);
    assert.deepEqual(step.state, over.state);
  }
  const again = brReduce(over.state, { kind: 'restart' });
  assert.equal(again.invalid, undefined);
  assert.deepEqual(again.state, brCreate(8, { mode: 'solo', difficulty: 2 }));
  assert.deepEqual(again.events, [{ kind: 'restart' }]);
});

test('level clear: the last brick loads the next layout and shortens the clock; clearing level 3 wins', () => {
  const base = create(2, 2);
  const oneLeft = (level) => ({
    ...base,
    ready: false,
    level,
    tickMs: brTickMs(2, level),
    bricks: Array.from({ length: BR_COLS * BR_ROWS }, (_, i) => (i === at(5, 4) ? '1' : '')),
    bricksLeft: 1,
    ball: { x: 4, y: 5, dx: 1, dy: -1 },
  });
  const cleared = brReduce(oneLeft(1), tick(0));
  assert.equal(cleared.state.level, 2);
  assert.equal(cleared.state.bricksLeft, 40);
  assert.equal(cleared.state.bricks.length, BR_COLS * BR_ROWS);
  assert.equal(cleared.state.bricks.filter((b) => b === '2').length, 20);
  assert.equal(cleared.state.score, 10);
  assert.equal(cleared.state.tickMs, brTickMs(2, 2));
  assert.ok(cleared.state.tickMs < brTickMs(2, 1));
  assert.equal(cleared.state.ready, true, 'the next level waits for a serve');
  assert.equal(cleared.state.status, 'playing');
  assert.deepEqual(
    cleared.events.map((e) => e.kind),
    ['brick', 'level'],
  );
  assert.equal(brOutcome(cleared.state), null);
  assert.deepEqual(brReduce(cleared.state, tick(0)).state.ball, cleared.state.ball, 'parked ball waits');

  const won = brReduce(oneLeft(3), tick(0));
  assert.equal(won.state.status, 'won');
  assert.equal(won.state.bricksLeft, 0);
  assert.deepEqual(
    won.events.map((e) => e.kind),
    ['brick', 'win'],
  );
  assert.deepEqual(brOutcome(won.state), { result: 'win', score: 10, detail: 'cleared 3 levels' });
  assert.equal(brReduce(won.state, tick(0)).invalid, true, 'a won game is over');
  assert.equal(brReduce(won.state, steer(1)).invalid, true);
});

test('brLandingX: matches the column a brick-free ball really lands on', () => {
  const base = create(1);
  const probe = (ball) => brLandingX({ ...base, ready: false, ball });
  assert.equal(probe({ x: 5, y: 0, dx: 1, dy: -1 }), 5, 'a rising ball reports its own column');
  assert.equal(probe({ x: 5, y: BR_ROWS - 1, dx: 1, dy: 1 }), 5, 'no steps left');
  assert.equal(probe({ x: 0, y: 2, dx: 1, dy: 1 }), 8);
  assert.equal(probe({ x: 1, y: 2, dx: -1, dy: 1 }), 10);
  assert.equal(probe({ x: BR_COLS - 1, y: 2, dx: 1, dy: 1 }), 2);
  assert.equal(probe({ x: 0, y: BR_ROWS - 3, dx: 1, dy: 1 }), 2);

  // Cross-check the formula against actually ticking a full-width paddle board.
  const empty = {
    ...base,
    ready: false,
    paddleX: 0,
    paddleW: BR_COLS,
    bricks: Array(BR_COLS * BR_ROWS).fill(''),
    bricksLeft: 0,
  };
  const simulate = (ball) => {
    let s = { ...empty, ball };
    for (let i = 0; i < BR_ROWS * 4; i += 1) {
      s = brReduce(s, tick(i)).state;
      if (s.ready) return null;
      if (s.ball.dy === -1) return s.ball.x;
    }
    return null;
  };
  for (const dx of [-1, 1]) {
    for (const x of [0, 1, 4, 5, 6, 10, BR_COLS - 1]) {
      for (const y of [0, 4, 8, 12, BR_ROWS - 2]) {
        const ball = { x, y, dx, dy: 1 };
        assert.equal(probe(ball), simulate(ball), `landing for x=${x} y=${y} dx=${dx}`);
      }
    }
  }
});

test('hint: serves when ready, steers toward the landing column, waits when lined up, null when over', () => {
  const base = create(4);
  assert.deepEqual(brHint(base), { kind: 'serve' });
  const far = { ...base, ready: false, paddleX: 0, ball: { x: 10, y: 8, dx: 1, dy: 1 } };
  const landed = brLandingX(far);
  assert.ok(landed >= BR_PADDLE_W, 'the landing column is to the right of the paddle');
  const h = brHint(far);
  assert.deepEqual(h, { kind: 'steer', dir: 1 });
  assert.equal(brReduce(far, h).invalid, undefined, 'the hint is a legal action');

  let cur = far;
  for (let i = 0; i < BR_COLS; i += 1) {
    const action = brHint(cur);
    assert.equal(brReduce(cur, action).invalid, undefined, `hint ${action.kind} must be legal`);
    if (action.kind !== 'steer') break;
    cur = brReduce(cur, action).state;
  }
  assert.ok(landed >= cur.paddleX && landed < cur.paddleX + cur.paddleW, 'the paddle covers the landing column');
  assert.equal(brHint(cur).kind, 'tick');

  const over = brReduce(
    { ...base, ready: false, lives: 1, paddleX: 0, ball: { x: 10, y: BR_ROWS - 2, dx: 1, dy: 1 } },
    tick(0),
  ).state;
  assert.equal(over.status, 'over');
  assert.equal(brHint(over), null);
});

test('view: a 12x18 grid with the bricks, the paddle row and the ball cursor', () => {
  const s = create(3);
  const v = brView(s);
  assert.equal(v.kind, 'grid');
  assert.equal(v.cols, BR_COLS);
  assert.equal(v.rows, BR_ROWS);
  assert.equal(v.cells.length, BR_COLS * BR_ROWS);
  assert.equal(v.cells.filter((c) => c.state === 'brick').length, 40);
  assert.equal(v.cells[at(1, 1)].text, '#');
  assert.equal(v.cells[at(1, 1)].color, BR_COLORS[(1 - BR_BRICK_Y0) % BR_COLORS.length]);
  assert.equal(v.cells[at(0, 0)].state, 'empty');
  for (let i = 0; i < BR_PADDLE_W; i += 1) {
    assert.equal(v.cells[at(PADDLE_X + i, BR_ROWS - 1)].state, 'paddle');
  }
  const ballCell = v.cells[at(s.ball.x, s.ball.y)];
  assert.equal(ballCell.state, 'ball');
  assert.equal(ballCell.selected, true);
  assert.deepEqual(v.cursor, { x: s.ball.x, y: s.ball.y });
  assert.equal(v.cells.filter((c) => c.state === 'ball').length, 1);

  const l2 = brView({ ...s, bricks: brLoadBricks(2), bricksLeft: 40, level: 2 });
  assert.equal(l2.cells.filter((c) => c.state === 'brick-hard' && c.text === '=').length, 20);
  assert.equal(l2.cells.filter((c) => c.state === 'brick').length, 20);
  for (const c of [...v.cells, ...l2.cells]) {
    if (c.color) assert.match(c.color, /^#[0-9a-f]{6}$/, 'colours are plain hex, never a theme key');
  }
});

test('purity, determinism and replay round-trip on a scripted log', () => {
  const s = create(12);
  const before = JSON.stringify(s);
  const log = [serve, tick(0), steer(-1), tick(1), tick(2), steer(1), tick(3), tick(4), tick(5)];
  let cur = s;
  for (const action of log) {
    const step = brReduce(cur, action);
    assert.equal(step.invalid, undefined, `${action.kind} should be legal`);
    assert.deepEqual(JSON.parse(JSON.stringify(step.state)), step.state);
    cur = step.state;
  }
  assert.equal(JSON.stringify(s), before, 'reduce never mutates its input');
  const replayed = brReplay(log, { seed: 12, mode: 'solo', difficulty: 2 });
  assert.equal(hashState(replayed), hashState(cur), 'replay rebuilds the same state hash');
  assert.deepEqual(replayed, cur);
  assert.deepEqual(brReplay(log, { seed: 12, mode: 'solo', difficulty: 2 }), replayed);
  assert.equal(hashState(create(12)), hashState(breakout.create(12, { mode: 'solo', difficulty: 2 })));
});

runSpecSuite({
  spec: breakout,
  id: 'breakout',
  family: 'arcade',
  opts: { mode: 'solo', difficulty: 2 },
  replay: (log, options) => brReplay(log, options),
  pick: (state, rng) => {
    if (state.status !== 'playing') return null;
    const r = rng.next();
    if (state.ready) return r < 0.8 ? serve : tick(state.ticks);
    if (r < 0.25) return steer(rng.int(2) === 0 ? -1 : 1);
    return tick(state.ticks);
  },
});
