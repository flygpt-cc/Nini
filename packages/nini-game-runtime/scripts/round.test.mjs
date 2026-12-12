#!/usr/bin/env node
/**
 * Round / phase / seat projection tests.
 *
 *   node packages/nini-game-runtime/scripts/round.test.mjs
 *
 * Two scopes:
 *   1. engine mechanics — phase order, dead seats skipped, per-seat on_error,
 *      phase.after, host asks;
 *   2. the §3.7 projection promise — host/seat variables never appear in the
 *      wrong view (asserted by scanning serialized views, not by eyeballing).
 *
 * The last block plays the design's 6-player werewolf pack end to end (two
 * nights, two votes) and asserts a real outcome.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { fixture, loadEngine, makePack } from './_helpers.mjs';

const engine = loadEngine();
test.after(() => rmSync(engine.__outDir, { recursive: true, force: true }));

const { startRun, step, projectView } = engine;

const seatAnswer = (target) => ({ ok: true, data: { target } });

test('round runs phases in order, skips dead actors, and calls phase.after once', () => {
  const pack = makePack((p) => {
    p.players.seats = [
      { id: 's1', name: '甲', team: 'a' },
      { id: 's2', name: '乙', team: 'a' },
      { id: 's3', name: '丙', team: 'b' },
    ];
    p.vars.log = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 20 };
    p.vars.afterCount = { type: 'int', init: 0, scope: 'public', min: 0, max: 10 };
    p.vars.doneCount = { type: 'int', init: 0, scope: 'public', min: 0, max: 10 };
    p.vars.victim = { type: 'seat', init: 's2', scope: 'public' };
    p.scenes.a = {
      on_enter: [{ op: 'kill', var: 'victim' }],
      turn: {
        kind: 'round',
        phases: [
          {
            id: 'p1',
            actors: ['s1', 's2'],
            ask: {
              actor: 'seat',
              prompt: 'x',
              schema: {
                type: 'object',
                required: ['target'],
                properties: { target: { type: 'string', maxLength: 4 } },
              },
              bind: [{ var: 'log', path: 'target', mode: 'push' }],
            },
            after: [{ op: 'add', var: 'afterCount', by: 1 }],
          },
          {
            id: 'p2',
            actors: ['s3'],
            ask: {
              actor: 'seat',
              prompt: 'x',
              schema: {
                type: 'object',
                required: ['target'],
                properties: { target: { type: 'string', maxLength: 4 } },
              },
              bind: [{ var: 'log', path: 'target', mode: 'push' }],
            },
          },
        ],
        then: [{ op: 'add', var: 'doneCount', by: 1 }],
      },
    };
  });
  const result = step(pack, startRun(pack).state, {
    kind: 'round',
    answers: { s1: seatAnswer('s3'), s2: seatAnswer('s1'), s3: seatAnswer('s1') },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.vars.log, ['s3', 's1'], 'dead s2 was skipped');
  assert.equal(result.state.vars.afterCount, 1);
  assert.equal(result.state.vars.doneCount, 1);
});

test('a failing seat takes its own on_error and does not block the round', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
    p.vars.log = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 20 };
    const ask = {
      actor: 'seat',
      prompt: 'x',
      schema: {
        type: 'object',
        required: ['target'],
        properties: { target: { type: 'string', maxLength: 4 } },
      },
      bind: [{ var: 'log', path: 'target', mode: 'push' }],
      on_error: [{ op: 'push', var: 'log', value: 'miss' }],
    };
    p.scenes.a = {
      turn: { kind: 'round', phases: [{ id: 'p', actors: ['s1', 's2', 's3'], ask }] },
    };
  });
  const result = step(pack, startRun(pack).state, {
    kind: 'round',
    answers: {
      s1: seatAnswer('s2'),
      s2: { ok: false, error: 'timeout' },
      s3: { ok: true, data: { wrong: 1 } },
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.vars.log, ['s2', 'miss', 'miss']);
});

test('a seat with no answer at all is treated as a failure (on_error, never a stall)', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }, { id: 's2' }];
    p.vars.log = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 20 };
    p.scenes.a = {
      turn: {
        kind: 'round',
        phases: [
          {
            id: 'p',
            actors: ['s1', 's2'],
            ask: {
              actor: 'seat',
              prompt: 'x',
              schema: { type: 'object' },
              on_error: [{ op: 'push', var: 'log', value: 'miss' }],
            },
          },
        ],
      },
    };
  });
  const result = step(pack, startRun(pack).state, {
    kind: 'round',
    answers: { s1: { ok: true, data: {} } },
  });
  assert.deepEqual(result.state.vars.log, ['miss']);
  assert.equal(result.pending.kind, 'round');
});

test('host asks run once per phase even with several actors', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }, { id: 's2' }];
    p.vars.verdict = { type: 'string', init: '', scope: 'public', max_chars: 20 };
    p.scenes.a = {
      turn: {
        kind: 'round',
        phases: [
          {
            id: 'judge',
            actors: ['s1', 's2'],
            ask: {
              actor: 'host',
              prompt: 'x',
              schema: {
                type: 'object',
                required: ['text'],
                properties: { text: { type: 'string', maxLength: 10 } },
              },
              bind: [{ var: 'verdict', path: 'text' }],
            },
          },
        ],
      },
    };
  });
  const result = step(pack, startRun(pack).state, {
    kind: 'round',
    answers: { host: { ok: true, data: { text: '一次' } } },
  });
  assert.equal(result.state.vars.verdict, '一次');
});

test('parallel is only a scheduling hint: outcome does not depend on it', () => {
  const build = (parallel) =>
    makePack((p) => {
      p.players.seats = [{ id: 's1' }, { id: 's2' }];
      p.vars.votes = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 6 };
      p.scenes.a = {
        turn: {
          kind: 'round',
          phases: [
            {
              id: 'p',
              actors: ['s1', 's2'],
              parallel,
              ask: {
                actor: 'seat',
                prompt: 'x',
                schema: {
                  type: 'object',
                  required: ['target'],
                  properties: { target: { type: 'string', maxLength: 4 } },
                },
                bind: [{ var: 'votes', path: 'target', mode: 'push' }],
              },
            },
          ],
        },
      };
    });
  const answers = { s1: seatAnswer('s2'), s2: seatAnswer('s1') };
  const a = step(build(true), startRun(build(true)).state, { kind: 'round', answers });
  const b = step(build(false), startRun(build(false)).state, { kind: 'round', answers });
  assert.deepEqual(a.state.vars, b.state.vars);
});

test('public view never contains host or seat-scoped variables', () => {
  const pack = makePack((p) => {
    p.vars = {};
    p.players.seats = [
      { id: 'p1', name: '狼', role: 'wolf', team: 'wolf' },
      { id: 'p3', name: '预言家', role: 'seer', team: 'village' },
    ];
    p.vars.publicScore = { type: 'int', init: 3, scope: 'public', min: 0, max: 10 };
    p.vars.secret = { type: 'string', init: 'HOST-ONLY', scope: 'host', max_chars: 30 };
    p.vars.seerResult = { type: 'string', init: 'WOLF-SEAT-P3', scope: 'seat:p3', max_chars: 30 };
    p.scenes.a = { turn: { kind: 'choice' }, choices: [{ id: 'go', label: '走' }] };
  });
  const state = startRun(pack).state;
  const pub = projectView(pack, state, { kind: 'public' });
  assert.deepEqual(Object.keys(pub.vars), ['publicScore']);
  assert.equal(pub.vars.publicScore, 3);
  const serialized = JSON.stringify(pub);
  assert.equal(serialized.includes('HOST-ONLY'), false);
  assert.equal(serialized.includes('WOLF-SEAT-P3'), false);
  assert.equal(serialized.includes('seer'), false, 'roles stay hidden from the spectator view');
});

test('seat view sees only its own secret; host view sees everything', () => {
  const pack = makePack((p) => {
    p.vars = {};
    p.players.seats = [
      { id: 'p3', name: '预言家', role: 'seer', team: 'village' },
      { id: 'p4', name: '村民', role: 'villager', team: 'village' },
    ];
    p.vars.seerResult = { type: 'string', init: 'P3-SECRET', scope: 'seat:p3', max_chars: 30 };
    p.vars.friendResult = { type: 'string', init: 'P4-SECRET', scope: 'seat:p4', max_chars: 30 };
    p.vars.secret = { type: 'string', init: 'HOST-SECRET', scope: 'host', max_chars: 30 };
    p.scenes.a = { turn: { kind: 'choice' }, choices: [{ id: 'go', label: '走' }] };
  });
  const state = startRun(pack).state;

  const p3 = projectView(pack, state, { kind: 'seat', id: 'p3' });
  assert.deepEqual(Object.keys(p3.vars).sort(), ['seerResult']);
  assert.equal(p3.vars.seerResult, 'P3-SECRET');
  assert.equal(JSON.stringify(p3).includes('P4-SECRET'), false);
  assert.equal(JSON.stringify(p3).includes('HOST-SECRET'), false);
  assert.equal(p3.seats.find((s) => s.id === 'p3').role, 'seer');
  assert.equal(p3.seats.find((s) => s.id === 'p4').role, undefined);

  const host = projectView(pack, state, { kind: 'host' });
  assert.equal(host.vars.seerResult, 'P3-SECRET');
  assert.equal(host.vars.friendResult, 'P4-SECRET');
  assert.equal(host.vars.secret, 'HOST-SECRET');
  assert.equal(host.seats.find((s) => s.id === 'p4').role, 'villager');
});

test('alive counts per team and overall follow kill', () => {
  const pack = makePack((p) => {
    p.players.seats = [
      { id: 'p1', team: 'wolf' },
      { id: 'p2', team: 'wolf' },
      { id: 'p3', team: 'village' },
    ];
    p.vars.target = { type: 'seat', init: 'p3', scope: 'public' };
    p.scenes.a = {
      on_enter: [{ op: 'kill', var: 'target' }],
      turn: { kind: 'choice' },
      choices: [{ id: 'go', label: '走' }],
    };
  });
  const state = startRun(pack).state;
  const pub = projectView(pack, state, { kind: 'public' });
  assert.equal(pub.alive.wolf, 2);
  assert.equal(pub.alive.village, 0);
  assert.equal(pub.alive.all, 2);
  assert.equal(pub.seats.find((s) => s.id === 'p3').alive, false);
});

test('werewolf-6 plays two nights / two votes to villagers_win', () => {
  const pack = fixture('werewolf-6.json');
  const start = startRun(pack, { seed: 5 });
  assert.equal(start.pending.kind, 'round');
  assert.equal(start.state.scene, 'night');

  // Night 1: both wolves pick p3, the seer checks p1.
  const night1 = step(pack, start.state, {
    kind: 'round',
    answers: { p1: seatAnswer('p3'), p2: seatAnswer('p3'), p3: seatAnswer('p1') },
  });
  assert.equal(night1.ok, true);
  assert.equal(night1.state.scene, 'dawn');
  assert.equal(night1.state.vars.wolf_target, 'p3');
  assert.equal(night1.state.vars.seer_result, 'wolf');
  assert.deepEqual(night1.state.vars.wolf_votes, []);
  assert.equal(night1.state.seats.p3.alive, false);
  assert.equal(night1.finished, false);
  assert.equal(night1.pending.kind, 'choice');

  // Day 1: everybody votes p1.
  const dawn1 = step(pack, night1.state, { kind: 'choice', id: 'go' });
  assert.equal(dawn1.state.scene, 'vote');
  const vote1 = step(pack, dawn1.state, {
    kind: 'round',
    answers: {
      p1: seatAnswer('p2'),
      p2: seatAnswer('p1'),
      p4: seatAnswer('p1'),
      p5: seatAnswer('p1'),
      p6: seatAnswer('p1'),
    },
  });
  assert.equal(vote1.state.vars.executed, 'p1', 'mode picks the 4-vote target');
  assert.equal(vote1.state.seats.p1.alive, false);
  assert.equal(vote1.state.scene, 'dusk');
  assert.equal(vote1.state.vars.round, 2);

  // Night 2: the surviving wolf eats p4; the dead seer is skipped.
  const dusk1 = step(pack, vote1.state, { kind: 'choice', id: 'next' });
  assert.equal(dusk1.state.scene, 'night');
  const night2 = step(pack, dusk1.state, {
    kind: 'round',
    answers: { p2: seatAnswer('p4') },
  });
  assert.equal(night2.state.scene, 'dawn');
  assert.equal(night2.state.vars.wolf_target, 'p4');
  assert.equal(night2.state.seats.p4.alive, false);
  assert.equal(night2.state.vars.round, 2, 'seer phase skipped, round counter untouched');

  // Day 2: p2 is voted out -> no wolves left.
  const dawn2 = step(pack, night2.state, { kind: 'choice', id: 'go' });
  const vote2 = step(pack, dawn2.state, {
    kind: 'round',
    answers: { p2: seatAnswer('p5'), p5: seatAnswer('p2'), p6: seatAnswer('p2') },
  });
  assert.equal(vote2.ok, true);
  assert.equal(vote2.finished, true);
  assert.equal(vote2.outcome, 'villagers_win');
  assert.equal(vote2.state.seats.p2.alive, false);
  assert.deepEqual(
    Object.fromEntries(Object.entries(vote2.state.seats).map(([id, s]) => [id, s.alive])),
    { p1: false, p2: false, p3: false, p4: false, p5: true, p6: true },
  );

  // Spectator view after the game never leaks the hidden seat/role data.
  const pub = projectView(pack, vote2.state, { kind: 'public' });
  const json = JSON.stringify(pub);
  assert.equal(json.includes('wolf_votes'), false);
  assert.equal(json.includes('seer_result'), false);
  assert.equal(json.includes('"role"'), false);
});

test('a malformed answers payload is treated as "no answers", never a crash', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }];
    p.vars.log = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 10 };
    p.scenes.a = {
      turn: {
        kind: 'round',
        phases: [
          {
            id: 'p',
            actors: ['s1'],
            ask: {
              actor: 'seat',
              prompt: 'x',
              schema: { type: 'object' },
              on_error: [{ op: 'push', var: 'log', value: 'miss' }],
            },
          },
        ],
      },
    };
  });
  const result = step(pack, startRun(pack).state, { kind: 'round', answers: 'not-an-object' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.vars.log, ['miss']);
});
