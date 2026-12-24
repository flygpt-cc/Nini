/**
 * Sokoban (C100-110) rule spec.
 *
 * The level boards are data in `src/games/puzzle/sokoban.ts`; `SK_SOLUTIONS`
 * holds one offline-BFS move string per board and this spec replays every one
 * of them, so a board can never silently become unsolvable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runSpecSuite, jsonClone } from './_harness.mjs';
import {
  SK_BANDS,
  SK_DIR_ORDER,
  SK_LEVELS,
  SK_META,
  SK_SOLUTIONS,
  skCreate,
  skFromLevel,
  skHint,
  skAdvance,
  skLevelFor,
  skOnGoal,
  skParse,
  skReplay,
  skReduce,
  skSolved,
  skView,
  sokoban,
} from '../../src/games/puzzle/sokoban.ts';

const LETTER = { U: 'up', D: 'down', L: 'left', R: 'right' };

/** Turn a solution string ("LLUUR") into a list of actions. */
const actionsOf = (str) => [...str].map((c) => ({ kind: 'move', dir: LETTER[c] }));

const applyAll = (state, actions) => actions.reduce((s, a) => skReduce(s, a).state, state);

test('meta: sokoban is a solo puzzle with a stable identity', () => {
  assert.equal(SK_META.id, 'sokoban');
  assert.equal(SK_META.family, 'puzzle');
  assert.deepEqual([...SK_META.modes], ['solo']);
  assert.equal(SK_META.players, 1);
  assert.equal(SK_LEVELS.length, 6);
  assert.equal(SK_SOLUTIONS.length, SK_LEVELS.length, 'one solution per board');
  assert.deepEqual([...SK_DIR_ORDER].sort(), ['down', 'left', 'right', 'up']);
  assert.equal(Object.keys(SK_BANDS).length, 3);
});

test('levels: every board parses, is surrounded by walls and has a crate per goal', () => {
  for (const [i, level] of SK_LEVELS.entries()) {
    const p = skParse(level.rows);
    assert.equal(p.walls.length, p.cols * p.rows, `${level.name}: flag length`);
    assert.equal(p.boxes.length, p.goals.filter(Boolean).length, `${level.name}: crates vs goals`);
    assert.ok(p.boxes.length >= 1, `${level.name}: at least one crate`);
    assert.ok(!p.walls[p.player], `${level.name}: player is not inside a wall`);
    for (const b of p.boxes) {
      assert.ok(!p.walls[b], `${level.name}: crate #${b} sits in a wall`);
      assert.notEqual(b, p.player, `${level.name}: crate on the player`);
    }
    // Closed board: the first row and column are walls, so nothing can leave.
    for (let x = 0; x < p.cols; x += 1) assert.ok(p.walls[x], `${level.name}: top row open at ${x}`);
    for (let y = 0; y < p.rows; y += 1) assert.ok(p.walls[y * p.cols], `${level.name}: left column open at row ${y}`);
    assert.equal(new Set(level.rows.map((r) => r.length)).size, 1, `${level.name}: ragged rows`);
  }
});

test('levels: the precomputed solutions really solve their boards', () => {
  for (const [i, str] of SK_SOLUTIONS.entries()) {
    const start = skFromLevel(i, 11, 2);
    assert.equal(start.level, i);
    assert.equal(skSolved(start), false, `${SK_LEVELS[i].name}: already solved at the start`);
    let state = start;
    for (const action of actionsOf(str)) {
      const step = skReduce(state, action);
      assert.ok(!step.invalid, `${SK_LEVELS[i].name}: solution hits an illegal move at ${state.moves}`);
      state = step.state;
    }
    assert.equal(state.status, 'won', `${SK_LEVELS[i].name}: solution ${str} must win`);
    assert.equal(skSolved(state), true);
    assert.equal(skOnGoal(state), state.boxes.length);
    // Every push landed a crate on a goal box count-wise: moves >= pushes.
    assert.ok(state.pushes <= state.moves);
    assert.deepEqual(state.boxes, state.goals.flatMap((g, idx) => (g ? [idx] : [])));
  }
});

test('skParse: reads *, + and blanks, sorts crates and rejects a board with no player', () => {
  const p = skParse(['####', '#+*#', '#$ #', '####']);
  assert.equal(p.cols, 4);
  assert.equal(p.rows, 4);
  assert.equal(p.player, 5, '+ marks both the player and a goal');
  assert.equal(p.goals[5], true);
  assert.deepEqual(p.boxes, [6, 9]);
  assert.equal(p.goals[6], true, '* marks both a crate and a goal');
  assert.equal(p.goals[9], false);
  assert.throws(() => skParse(['####', '# $#', '####']), /no player/);
});

test('create: difficulty picks the band, the seed picks inside it', () => {
  for (const d of [1, 2, 3]) {
    for (const seed of [0, 1, 2, 7, 12345, -3]) {
      const state = skCreate(seed, { mode: 'solo', difficulty: d });
      assert.ok(SK_BANDS[d].includes(state.level), `difficulty ${d} seed ${seed} -> level ${state.level}`);
      assert.equal(state.level, skLevelFor(d, seed));
      assert.equal(state.difficulty, d);
      assert.equal(state.status, 'playing');
      assert.equal(state.moves, 0);
      assert.equal(state.pushes, 0);
      assert.deepEqual(state.history, []);
      assert.notEqual(state.player, -1);
    }
  }
  // Deterministic: same seed + difficulty -> identical state.
  const a = skCreate(99, { mode: 'solo', difficulty: 3 });
  const b = skCreate(99, { mode: 'solo', difficulty: 3 });
  assert.deepEqual(jsonClone(a), jsonClone(b));
  // Same seed, different difficulty -> different band (never the same board).
  assert.notEqual(
    skCreate(4, { mode: 'solo', difficulty: 1 }).level,
    skCreate(4, { mode: 'solo', difficulty: 3 }).level,
  );
});

test('move: a walk costs one move, a push costs one push, and both are reversible', () => {
  // level 0: ######/#    #/# @$.#/#    #/######  player at (2,2), crate at (3,2)
  const start = skFromLevel(0, 5, 1);
  assert.equal(start.player, 14);
  assert.deepEqual(start.boxes, [15]);
  const up = skReduce(start, { kind: 'move', dir: 'up' });
  assert.ok(!up.invalid);
  assert.equal(up.state.player, 8, 'one row up is -cols');
  assert.equal(up.state.moves, 1);
  assert.equal(up.state.pushes, 0);
  assert.equal(up.state.boxes[0], 15, 'walking does not move a crate');
  assert.deepEqual(up.events.map((e) => e.kind), ['move']);
  assert.equal(up.state.history.length, 1);
  assert.deepEqual(up.state.history[0], { player: 14, boxFrom: -1, boxTo: -1 });

  const push = skReduce(start, { kind: 'move', dir: 'right' });
  assert.ok(!push.invalid);
  assert.equal(push.state.player, 15);
  assert.deepEqual(push.state.boxes, [16], 'the crate moved one step right, onto the goal');
  assert.equal(push.state.moves, 1);
  assert.equal(push.state.pushes, 1);
  assert.equal(push.state.status, 'won');
  assert.equal(push.events[0].kind, 'push');
  assert.equal(push.events[0].dir, 'right');
  assert.ok(push.events.some((e) => e.kind === 'win'));
});

test('move: walls, crates against crates and a blocked walk are rejected untouched', () => {
  // level 1 (`turn-up`): #######/#  .  #/#     #/# $@  #/#     #/#######
  // cols 7: player at (3,3)=24, crate at (2,3)=23, floor beyond at (1,3)=22.
  const start = skFromLevel(1, 5, 1);
  assert.equal(start.player, 24);
  assert.deepEqual(start.boxes, [23]);

  // A legal push left moves the crate to 22 and keeps the box list sorted.
  const okPush = skReduce(start, { kind: 'move', dir: 'left' });
  assert.ok(!okPush.invalid, 'pushing into free floor is legal');
  assert.equal(okPush.state.player, 23);
  assert.deepEqual(okPush.state.boxes, [22]);
  assert.equal(okPush.state.pushes, 1);

  // Crate against crate: a second crate on the far side blocks the push.
  const jam = { ...start, boxes: [22, 23] };
  const jammed = skReduce(jam, { kind: 'move', dir: 'left' });
  assert.equal(jammed.invalid, true, 'a crate cannot be pushed into another crate');
  assert.deepEqual(jammed.state, jam);
  assert.deepEqual(jammed.events, []);

  // Crate against wall: (0,3)=21 is the left border.
  const walled = skReduce({ ...start, boxes: [22], player: 23 }, { kind: 'move', dir: 'left' });
  assert.equal(walled.invalid, true, 'a crate cannot be pushed into a wall');

  // Walking into the border is rejected too.
  const intoWall = skReduce({ ...start, boxes: [], player: 22 }, { kind: 'move', dir: 'left' });
  assert.equal(intoWall.invalid, true, 'walking into a wall is rejected');
  assert.deepEqual(intoWall.state.boxes, []);

  const badDir = skReduce(start, { kind: 'move', dir: 'sideways' });
  assert.equal(badDir.invalid, true);
  assert.deepEqual(badDir.state, start);
});

test('undo: pops one entry, restores the exact previous state and the counters', () => {
  const start = skFromLevel(1, 3, 1);
  const history = [start];
  let state = start;
  for (const dir of ['up', 'left', 'right', 'down', 'up']) {
    const step = skReduce(state, { kind: 'move', dir });
    if (step.invalid) continue;
    state = step.state;
    history.push(state);
  }
  assert.ok(history.length > 2, 'need a non-trivial walk');
  let cursor = history.length - 1;
  while (cursor > 0) {
    const back = skReduce(state, { kind: 'undo' });
    assert.ok(!back.invalid);
    cursor -= 1;
    assert.deepEqual(jsonClone(back.state), history[cursor], `undo #${cursor} must match the earlier state`);
    state = back.state;
  }
  const empty = skReduce(state, { kind: 'undo' });
  assert.equal(empty.invalid, true, 'nothing left to undo');
  assert.deepEqual(empty.state, history[0]);
  assert.equal(state.moves, 0);
  assert.equal(state.pushes, 0);
});

test('undo: undoing a push puts the crate back and clears the win flag', () => {
  const start = skFromLevel(0, 5, 1);
  const won = skReduce(start, { kind: 'move', dir: 'right' }).state;
  assert.equal(won.status, 'won');
  assert.equal(skReduce(won, { kind: 'move', dir: 'left' }).invalid, true, 'no moves after a win');
  const back = skReduce(won, { kind: 'undo' });
  assert.equal(back.state.status, 'playing');
  assert.deepEqual(back.state.boxes, [15]);
  assert.equal(back.state.player, 14);
  assert.equal(back.state.pushes, 0);
  assert.equal(back.state.moves, 0);
  assert.deepEqual(jsonClone(back.state), jsonClone(start));
});

test('reset: rebuilds the board; a fresh board has nothing to reset', () => {
  const start = skFromLevel(2, 8, 2);
  const fresh = skReduce(start, { kind: 'reset' });
  assert.equal(fresh.invalid, true, 'resetting an untouched board is a no-op');
  assert.deepEqual(fresh.events, []);

  const moved = applyAll(start, actionsOf('U'));
  const reset = skReduce(moved, { kind: 'reset' });
  assert.ok(!reset.invalid);
  assert.deepEqual(jsonClone(reset.state), jsonClone(start));
  assert.deepEqual(reset.events.map((e) => e.kind), ['reset']);
  // Reset from a won board also works and gives the initial state back.
  const won = applyAll(skFromLevel(0, 5, 1), actionsOf(SK_SOLUTIONS[0]));
  assert.deepEqual(jsonClone(skReduce(won, { kind: 'reset' }).state), jsonClone(skFromLevel(0, 5, 1)));
});

test('win: outcome is scored, counts the moves and the pushes, and only exists on a win', () => {
  for (const [i, str] of SK_SOLUTIONS.entries()) {
    const start = skFromLevel(i, 21, 2);
    assert.equal(sokoban.outcome(start), null, `${SK_LEVELS[i].name}: no outcome before solving`);
    const done = applyAll(start, actionsOf(str));
    const out = sokoban.outcome(done);
    assert.ok(out, `${SK_LEVELS[i].name}: outcome after solving`);
    assert.equal(out.result, 'win');
    assert.ok(Number.isInteger(out.score) && out.score >= 0, 'score is a non-negative integer');
    assert.ok(out.score === 1000 - done.moves * 5 - done.pushes * 10 || out.score === 0);
    assert.ok(out.detail.includes(`${done.moves} 步`));
  }
});

test('hint: legal first move, null on a finished board, and greedily following it wins', () => {
  const solved = applyAll(skFromLevel(0, 5, 1), actionsOf(SK_SOLUTIONS[0]));
  assert.equal(skHint(solved), null, 'no hint once the board is solved');

  for (const [i, str] of SK_SOLUTIONS.entries()) {
    const start = skFromLevel(i, 42, 2);
    const hint = skHint(start);
    assert.ok(hint, `${SK_LEVELS[i].name}: hint available`);
    assert.equal(hint.kind, 'move');
    const step = skReduce(start, hint);
    assert.ok(!step.invalid, `${SK_LEVELS[i].name}: hint is a legal move`);
    // Greedy play following hints finishes the board.
    let state = start;
    let guard = 0;
    while (state.status !== 'won' && guard < 200) {
      const next = skHint(state);
      assert.ok(next, `${SK_LEVELS[i].name}: still hittable at step ${guard}`);
      const s = skReduce(state, next);
      assert.ok(!s.invalid, `${SK_LEVELS[i].name}: hint move is legal at step ${guard}`);
      state = s.state;
      guard += 1;
    }
    assert.equal(state.status, 'won', `${SK_LEVELS[i].name}: greedy hints win`);
    assert.ok(guard <= str.length, `${SK_LEVELS[i].name}: hint play is at most the known solution length`);
  }
});

test('view: grid dims, glyphs and goal flags line up with the state', () => {
  const start = skFromLevel(0, 5, 1);
  const view = skView(start);
  assert.equal(view.kind, 'grid');
  assert.equal(view.cols, 6);
  assert.equal(view.rows, 5);
  assert.equal(view.cells.length, 30);
  assert.deepEqual(view.cells[0], { text: '#', state: 'wall', color: 'wall' });
  assert.equal(view.cells[14].text, '@', 'player on plain floor');
  assert.equal(view.cells[14].selected, true);
  assert.equal(view.cells[15].text, '$', 'crate off a goal');
  assert.equal(view.cells[15].state, 'box');
  assert.equal(view.cells[16].text, '.', 'empty goal');
  assert.equal(view.cells[7].state, 'floor');

  const won = applyAll(start, actionsOf(SK_SOLUTIONS[0]));
  const done = skView(won);
  assert.equal(done.cells[15].text, '@', 'player standing on a goal uses +');
  assert.equal(done.cells[16].text, '*', 'crate on a goal uses *');
  assert.equal(done.cells[16].state, 'box-done');
  assert.deepEqual(jsonClone(done), done, 'view is JSON round-trippable');
});

test('skAdvance agrees with skReduce on walks and pushes', () => {
  const state = skFromLevel(2, 1, 2);
  for (const dir of SK_DIR_ORDER) {
    const step = skReduce(state, { kind: 'move', dir });
    const adv = skAdvance(state.player, state.boxes, dir, state);
    if (step.invalid) {
      assert.equal(adv, null, `reduce rejected ${dir}, so skAdvance must too`);
    } else {
      assert.ok(adv, `reduce accepted ${dir}`);
      assert.equal(adv.player, step.state.player);
      assert.deepEqual(adv.boxes, step.state.boxes);
    }
  }
});

const pick = (state, rng, i) => {
  const roll = rng.int(10);
  if (roll === 0) return { kind: 'undo' };
  if (roll === 1) return { kind: 'reset' };
  const dirs = [...SK_DIR_ORDER];
  return { kind: 'move', dir: dirs[(roll + i) % dirs.length] };
};

test('fuzz / determinism / replay: shared 2000-step suite', () => {
  const res = runSpecSuite({
    spec: sokoban,
    replay: (log, opts) => skReplay(log, opts),
    pick,
    id: 'sokoban',
    family: 'puzzle',
    seed: 20261225,
    opts: { mode: 'solo', difficulty: 2 },
  });
  assert.ok(res.committed > 0);
  assert.ok(res.invalidSeen > 0, 'the fuzz must also exercise rejected moves');
});

test('replay helper: action log round-trips from a seed or a fixed level', () => {
  const log = actionsOf('U').concat(actionsOf('D'));
  const fromSeed = skReplay(log, { seed: 3, mode: 'solo', difficulty: 2 });
  const direct = applyAll(skCreate(3, { mode: 'solo', difficulty: 2 }), log);
  assert.deepEqual(jsonClone(fromSeed), jsonClone(direct));

  const fromLevel = skReplay(actionsOf(SK_SOLUTIONS[4]), {
    seed: 0,
    mode: 'solo',
    difficulty: 3,
    level: 4,
  });
  assert.equal(fromLevel.status, 'won');
  assert.equal(fromLevel.level, 4);
});
