#!/usr/bin/env node
/**
 * Engine / op tests — each of the 15 atoms plus predicates, input kinds and
 * the two "can't deadlock" safety nets.
 *
 *   node packages/nini-game-runtime/scripts/ops.test.mjs
 *
 * Every op is exercised on its normal path *and* its documented edge (clamp,
 * cap, out-of-range no-op, per-turn goto budget, …). A pack that fails
 * validation is never used here on purpose: validation has its own file.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { deepFreeze, fixture, loadEngine, makePack, runScript } from './_helpers.mjs';

const engine = loadEngine();
test.after(() => rmSync(engine.__outDir, { recursive: true, force: true }));

const { startRun, step } = engine;

function stepAuto(pack, state, extra = {}) {
  return step(pack, state, { kind: 'auto', ...extra });
}

test('set / add / sub write and clamp to [min, max]', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = [
      { op: 'set', var: 'hp', value: 7 },
      { op: 'add', var: 'hp', by: 8 },
    ];
  });
  const start = startRun(pack);
  const result = stepAuto(pack, start.state);
  assert.equal(result.ok, true);
  assert.equal(result.state.vars.hp, 10, 'add clamps at max');
  assert.ok(result.events.some((e) => e.type === 'clamp' && e.var === 'hp'));

  const pack2 = makePack((p) => {
    p.scenes.a.turn.then = [{ op: 'sub', var: 'hp', by: 20 }];
  });
  const result2 = stepAuto(pack2, startRun(pack2).state);
  assert.equal(result2.state.vars.hp, 0, 'sub clamps at min');
});

test('toggle flips booleans only', () => {
  const pack = makePack((p) => {
    p.vars.flag = { type: 'bool', init: false, scope: 'public' };
    p.scenes.a.turn.then = [{ op: 'toggle', var: 'flag' }];
  });
  let state = startRun(pack).state;
  state = stepAuto(pack, state).state;
  assert.equal(state.vars.flag, true);
  state = stepAuto(pack, state).state;
  assert.equal(state.vars.flag, false);
});

test('push honours max_items and pop handles default / negative / out-of-range', () => {
  const pack = makePack((p) => {
    p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 2 };
    p.scenes.a.turn.then = [
      { op: 'push', var: 'bag', value: 'a' },
      { op: 'push', var: 'bag', value: 'b' },
      { op: 'push', var: 'bag', value: 'c' },
      { op: 'pop', var: 'bag' },
    ];
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.vars.bag, ['a'], 'third push dropped, pop removed the tail');
  assert.ok(result.events.some((e) => e.type === 'warn' && e.code === 'list-full'));
});

test('pop with an index removes that element; negative and out-of-range are no-ops', () => {
  const pack = makePack((p) => {
    p.vars.bag = {
      type: 'list',
      init: ['a', 'b', 'c'],
      scope: 'public',
      of: 'string',
      max_items: 5,
    };
    p.scenes.a.turn.then = [{ op: 'pop', var: 'bag', index: 0 }];
  });
  assert.deepEqual(stepAuto(pack, startRun(pack).state).state.vars.bag, ['b', 'c']);

  const neg = makePack((p) => {
    p.vars.bag = {
      type: 'list',
      init: ['a', 'b', 'c'],
      scope: 'public',
      of: 'string',
      max_items: 5,
    };
    p.scenes.a.turn.then = [{ op: 'pop', var: 'bag', index: -1 }];
  });
  assert.deepEqual(stepAuto(neg, startRun(neg).state).state.vars.bag, ['a', 'b']);

  const oob = makePack((p) => {
    p.vars.bag = { type: 'list', init: ['a'], scope: 'public', of: 'string', max_items: 5 };
    p.scenes.a.turn.then = [{ op: 'pop', var: 'bag', index: 9 }];
  });
  const out = stepAuto(oob, startRun(oob).state);
  assert.deepEqual(out.state.vars.bag, ['a']);
  assert.ok(out.events.some((e) => e.type === 'warn' && e.code === 'list-index'));
});

test('tally covers sum / max / min / count / any / all / mode and empty inputs', () => {
  const pack = makePack((p) => {
    p.vars.nums = { type: 'list', init: [1, 2, 3], scope: 'public', of: 'int', max_items: 10 };
    p.vars.flags = {
      type: 'list',
      init: [true, true, false],
      scope: 'public',
      of: 'bool',
      max_items: 10,
    };
    p.vars.votes = {
      type: 'list',
      init: ['a', 'b', 'b'],
      scope: 'public',
      of: 'string',
      max_items: 10,
    };
    p.vars.none = { type: 'list', init: [], scope: 'public', of: 'int', max_items: 10 };
    p.vars.noneBool = { type: 'list', init: [], scope: 'public', of: 'bool', max_items: 10 };
    p.vars.noneStr = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 10 };
    p.vars.sum = { type: 'int', init: 0, scope: 'public', min: -100, max: 100 };
    p.vars.max = { type: 'int', init: 0, scope: 'public', min: -100, max: 100 };
    p.vars.min = { type: 'int', init: 0, scope: 'public', min: -100, max: 100 };
    p.vars.count = { type: 'int', init: 0, scope: 'public', min: -100, max: 100 };
    p.vars.any = { type: 'bool', init: false, scope: 'public' };
    p.vars.all = { type: 'bool', init: true, scope: 'public' };
    p.vars.mode = { type: 'string', init: '', scope: 'public', max_chars: 20 };
    p.vars.emptySum = { type: 'int', init: -1, scope: 'public', min: -100, max: 100 };
    p.vars.emptyAny = { type: 'bool', init: true, scope: 'public' };
    p.vars.emptyAll = { type: 'bool', init: false, scope: 'public' };
    p.vars.emptyMax = { type: 'int', init: 42, scope: 'public', min: -100, max: 100 };
    p.vars.emptyMode = { type: 'string', init: 'keep', scope: 'public', max_chars: 20 };
    p.scenes.a.turn.then = [
      { op: 'tally', var: 'sum', from: 'nums', agg: 'sum' },
      { op: 'tally', var: 'max', from: 'nums', agg: 'max' },
      { op: 'tally', var: 'min', from: 'nums', agg: 'min' },
      { op: 'tally', var: 'count', from: 'nums', agg: 'count' },
      { op: 'tally', var: 'any', from: 'flags', agg: 'any' },
      { op: 'tally', var: 'all', from: 'flags', agg: 'all' },
      { op: 'tally', var: 'mode', from: 'votes', agg: 'mode' },
      { op: 'tally', var: 'emptySum', from: 'none', agg: 'sum' },
      { op: 'tally', var: 'emptyAny', from: 'noneBool', agg: 'any' },
      { op: 'tally', var: 'emptyAll', from: 'noneBool', agg: 'all' },
      { op: 'tally', var: 'emptyMax', from: 'none', agg: 'max' },
      { op: 'tally', var: 'emptyMode', from: 'noneStr', agg: 'mode' },
    ];
  });
  const { state } = stepAuto(pack, startRun(pack).state);
  assert.equal(state.vars.sum, 6);
  assert.equal(state.vars.max, 3);
  assert.equal(state.vars.min, 1);
  assert.equal(state.vars.count, 3);
  assert.equal(state.vars.any, true);
  assert.equal(state.vars.all, false);
  assert.equal(state.vars.mode, 'b');
  assert.equal(state.vars.emptySum, 0);
  assert.equal(state.vars.emptyAny, false);
  assert.equal(state.vars.emptyAll, true);
  assert.equal(state.vars.emptyMax, 42, 'max of empty list is a no-op');
  assert.equal(state.vars.emptyMode, 'keep', 'mode of empty list is a no-op');
});

test('tally(mode) ties break by declared seat order (not by insertion or hash)', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }, { id: 's2' }, { id: 's3' }];
    p.vars.votes = {
      type: 'list',
      init: ['s3', 's2', 's3', 's2'],
      scope: 'public',
      of: 'string',
      max_items: 6,
    };
    p.vars.target = { type: 'seat', init: '', scope: 'public' };
    p.scenes.a.turn.then = [{ op: 'tally', var: 'target', from: 'votes', agg: 'mode' }];
  });
  const { state } = stepAuto(pack, startRun(pack).state);
  assert.equal(state.vars.target, 's2', 'tie between s2/s3 resolves to the earlier seat');
});

test('tally(count) accepts a bool source', () => {
  const pack = makePack((p) => {
    p.vars.flag = { type: 'bool', init: true, scope: 'public' };
    p.vars.n = { type: 'int', init: 0, scope: 'public', min: 0, max: 10 };
    p.scenes.a.turn.then = [{ op: 'tally', var: 'n', from: 'flag', agg: 'count' }];
  });
  assert.equal(stepAuto(pack, startRun(pack).state).state.vars.n, 1);
});

test('roll is seed-deterministic, in range, and advances its counter', () => {
  const pack = makePack((p) => {
    p.vars.dice = { type: 'int', init: 0, scope: 'public', min: 0, max: 1000000 };
    p.scenes.a.turn.then = [{ op: 'roll', var: 'dice', dice: { count: 2, sides: 6 }, modifier: 3 }];
  });
  const values = [];
  for (let i = 0; i < 100; i += 1) {
    const { state } = stepAuto(pack, startRun(pack, { seed: 42 }).state, {});
    values.push(state.vars.dice);
    assert.ok(
      state.vars.dice >= 5 && state.vars.dice <= 15,
      `dice out of range: ${state.vars.dice}`,
    );
  }
  assert.equal(new Set(values).size, 1, 'same seed + same turn => same roll, 100/100 times');

  const other = [];
  for (let i = 0; i < 40; i += 1) {
    const seed = 1000 + i;
    other.push(stepAuto(pack, startRun(pack, { seed }).state).state.vars.dice);
  }
  assert.ok(new Set(other).size > 1, 'different seeds produce different rolls');

  // Two rolls in one turn consume distinct counters.
  const two = makePack((p) => {
    p.vars.a = { type: 'int', init: 0, scope: 'public', min: 0, max: 1000000 };
    p.vars.b = { type: 'int', init: 0, scope: 'public', min: 0, max: 1000000 };
    p.scenes.a.turn.then = [
      { op: 'roll', var: 'a', dice: { count: 1, sides: 100 } },
      { op: 'roll', var: 'b', dice: { count: 1, sides: 100 } },
    ];
  });
  const rolled = stepAuto(two, startRun(two, { seed: 7 }).state).state;
  assert.equal(rolled.rng.counter, 2, 'two rolls consume two counters');
  assert.ok(rolled.vars.a >= 1 && rolled.vars.a <= 100);
});

test('goto is allowed once per turn; a second jump is refused', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      turn: {
        kind: 'auto',
        then: [
          { op: 'goto', scene: 'b' },
          { op: 'goto', scene: 'c' },
        ],
      },
    };
    p.scenes.b = { turn: { kind: 'auto' } };
    p.scenes.c = { turn: { kind: 'auto' } };
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal(result.ok, true);
  assert.equal(result.state.scene, 'b');
  assert.ok(result.events.some((e) => e.type === 'warn' && e.code === 'goto-budget'));
});

test('jumping to the same scene twice in one turn is refused', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      turn: {
        kind: 'auto',
        then: [
          { op: 'goto', scene: 'b' },
          { op: 'goto', scene: 'b' },
        ],
      },
    };
    p.scenes.b = { turn: { kind: 'auto' } };
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal(result.state.scene, 'b');
  assert.ok(result.events.some((e) => e.type === 'warn' && e.code === 'goto-budget'));
});

test('on_enter cannot chain a second goto out of the entered scene', () => {
  const pack = makePack((p) => {
    p.scenes.a = { on_enter: [{ op: 'goto', scene: 'b' }], turn: { kind: 'auto' } };
    p.scenes.b = { on_enter: [{ op: 'goto', scene: 'a' }], turn: { kind: 'auto' } };
  });
  const start = startRun(pack);
  assert.equal(start.state.scene, 'b');
  assert.ok(start.events.some((e) => e.type === 'warn' && e.code === 'goto-budget'));
});

test('narrate substitutes declared vars and runtime strings, then appends', () => {
  const pack = makePack((p) => {
    p.vars.name = { type: 'string', init: '阿岚', scope: 'public', max_chars: 20 };
    p.vars.team = { type: 'list', init: ['p1', 'p2'], scope: 'public', of: 'string', max_items: 4 };
    p.scenes.a = {
      narration: '开场：{{name}}',
      on_enter: [{ op: 'narrate', text: '队伍 {{team}}，生命 {{hp}}' }],
      turn: { kind: 'auto', then: [{ op: 'narrate', text: '回合结束' }] },
    };
  });
  const start = startRun(pack);
  assert.deepEqual(start.narration, ['队伍 p1,p2，生命 5', '开场：阿岚']);
  const result = stepAuto(pack, start.state);
  assert.deepEqual(result.narration, ['回合结束']);
});

test('reveal copies host -> public one way and leaves the secret untouched', () => {
  const pack = makePack((p) => {
    p.vars.truth = { type: 'string', init: '谜底是海难', scope: 'host', max_chars: 100 };
    p.vars.answer = { type: 'string', init: '', scope: 'public', max_chars: 100 };
    p.scenes.a = {
      on_enter: [
        { op: 'reveal', from: 'truth', to: 'answer' },
        { op: 'narrate', text: '{{answer}}' },
      ],
      turn: { kind: 'auto' },
    };
  });
  const start = startRun(pack);
  assert.equal(start.state.vars.answer, '谜底是海难');
  assert.equal(start.state.vars.truth, '谜底是海难');
  assert.deepEqual(start.narration, ['谜底是海难']);
  assert.ok(start.events.some((e) => e.type === 'reveal'));
});

test('offer appends options to the pending turn, filters on `when`, and resets next turn', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      on_enter: [
        { op: 'offer', option: { id: 'free', label: '免费提示' } },
        {
          op: 'offer',
          option: { id: 'paid', label: '付费提示', when: { left: 'hp', op: 'lt', right: 0 } },
        },
      ],
      turn: { kind: 'choice' },
      choices: [{ id: 'base', label: '基础选项' }],
    };
  });
  const start = startRun(pack);
  assert.deepEqual(
    start.pending.choices.map((c) => c.id),
    ['base', 'free'],
  );
  const next = step(pack, start.state, { kind: 'choice', id: 'base' });
  assert.deepEqual(
    next.pending.choices.map((c) => c.id),
    ['base'],
    'one-shot offer is gone next turn',
  );
});

test('offer from a choice op reaches the next pending turn', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      turn: { kind: 'choice' },
      choices: [
        {
          id: 'open',
          label: '打开',
          ops: [{ op: 'offer', option: { id: 'secret', label: '密道' } }],
        },
      ],
    };
  });
  const start = startRun(pack);
  const next = step(pack, start.state, { kind: 'choice', id: 'open' });
  assert.deepEqual(
    next.pending.choices.map((c) => c.id),
    ['open', 'secret'],
  );
});

test('end finishes the run with a declared outcome and ignores later ops', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = [
      { op: 'end', outcome: 'done', reason: '玩家认输' },
      { op: 'set', var: 'hp', value: 0 },
    ];
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal(result.finished, true);
  assert.equal(result.outcome, 'done');
  assert.equal(result.reason, '玩家认输');
  assert.equal(result.pending, null);
  assert.equal(result.state.vars.hp, 5, 'ops after end do not run');

  const again = stepAuto(pack, result.state);
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'run-ended');
});

test('branch runs exactly one arm and supports right_var comparisons', () => {
  const pack = makePack((p) => {
    p.vars.a = { type: 'int', init: 3, scope: 'public', min: 0, max: 10 };
    p.vars.b = { type: 'int', init: 2, scope: 'public', min: 0, max: 10 };
    p.scenes.a.turn.then = [
      {
        op: 'branch',
        if: { left: 'a', op: 'gte', right_var: 'b' },
        then: [{ op: 'set', var: 'hp', value: 9 }],
        else: [{ op: 'set', var: 'hp', value: 1 }],
      },
    ];
  });
  assert.equal(stepAuto(pack, startRun(pack).state).state.vars.hp, 9);
});

test('predicates: eq/ne/lt/lte/gt/gte/in/contains/empty/starts_with/ends_with', () => {
  const runWith = (pred, vars) => {
    const pack = makePack((p) => {
      Object.assign(p.vars, vars);
      p.scenes.a.turn.then = [
        {
          op: 'branch',
          if: pred,
          then: [{ op: 'set', var: 'hp', value: 10 }],
          else: [{ op: 'set', var: 'hp', value: 0 }],
        },
      ];
    });
    return stepAuto(pack, startRun(pack).state).state.vars.hp;
  };
  const s = { word: { type: 'string', init: '海龟', scope: 'public', max_chars: 20 } };
  const l = {
    list: { type: 'list', init: ['a', 'b'], scope: 'public', of: 'string', max_items: 5 },
  };
  const e = { emptyList: { type: 'list', init: [], scope: 'public', of: 'string', max_items: 5 } };
  assert.equal(runWith({ left: 'hp', op: 'eq', right: 5 }), 10);
  assert.equal(runWith({ left: 'hp', op: 'ne', right: 4 }), 10);
  assert.equal(runWith({ left: 'hp', op: 'lt', right: 6 }), 10);
  assert.equal(runWith({ left: 'hp', op: 'lte', right: 5 }), 10);
  assert.equal(runWith({ left: 'hp', op: 'gt', right: 4 }), 10);
  assert.equal(runWith({ left: 'hp', op: 'gte', right: 5 }), 10);
  assert.equal(runWith({ left: 'hp', op: 'in', right: [1, 5, 9] }), 10);
  assert.equal(runWith({ left: 'word', op: 'contains', right: '龟' }, s), 10);
  assert.equal(runWith({ left: 'word', op: 'starts_with', right: '海' }, s), 10);
  assert.equal(runWith({ left: 'word', op: 'ends_with', right: '龟' }, s), 10);
  assert.equal(runWith({ left: 'list', op: 'contains', right: 'b' }, l), 10);
  assert.equal(runWith({ left: 'emptyList', op: 'empty' }, e), 10);
  assert.equal(runWith({ left: 'word', op: 'empty' }, s), 0);
});

test('timeout input runs scene timeout ops and keeps the same turn', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      narration: '等待中。',
      turn: { kind: 'text', max_chars: 20 },
      timeout: { seconds: 60, ops: [{ op: 'narrate', text: '没有人说话。' }] },
    };
  });
  const start = startRun(pack);
  const result = step(pack, start.state, { kind: 'timeout' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.narration, ['没有人说话。']);
  assert.equal(result.pending.kind, 'text');
  assert.equal(result.state.turn, 1);

  const noTimeout = makePack();
  const bad = step(noTimeout, startRun(noTimeout).state, { kind: 'timeout' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'no-timeout');
});

test('mismatched input is rejected without touching state', () => {
  const pack = makePack((p) => {
    p.scenes.a = { turn: { kind: 'choice' }, choices: [{ id: 'go', label: '走' }] };
  });
  const start = startRun(pack);
  const before = JSON.stringify(start.state);

  const unknown = step(pack, start.state, { kind: 'choice', id: 'ghost' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'unknown-choice');
  assert.equal(JSON.stringify(unknown.state), before);

  const wrongKind = step(pack, start.state, { kind: 'text', text: 'hi' });
  assert.equal(wrongKind.ok, false);
  assert.equal(wrongKind.error.code, 'input-kind');
});

test('turn.next is followed when no op jumps', () => {
  const pack = makePack((p) => {
    p.scenes.a = { turn: { kind: 'auto', next: 'b' } };
    p.scenes.b = { turn: { kind: 'auto' } };
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal(result.state.scene, 'b');
});

test('text turns bind and truncate input, then run the ask handler', () => {
  const pack = makePack((p) => {
    p.vars.answer = { type: 'string', init: '', scope: 'public', max_chars: 20 };
    p.vars.verdict = { type: 'string', init: '', scope: 'public', enum: ['yes', 'no'] };
    p.vars.reply = { type: 'string', init: '', scope: 'public', max_chars: 30 };
    p.scenes.a = {
      turn: {
        kind: 'text',
        max_chars: 5,
        bind_input: 'answer',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: '回答 {{input}}',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['verdict', 'reply'],
              properties: {
                verdict: { enum: ['yes', 'no'] },
                reply: { type: 'string', maxLength: 10 },
              },
            },
            bind: [
              { var: 'verdict', path: 'verdict' },
              { var: 'reply', path: 'reply' },
            ],
            then: [{ op: 'narrate', text: '主持人：{{reply}}' }],
            on_error: [{ op: 'narrate', text: '（主持人沉默。）' }],
          },
        },
      },
    };
  });
  const start = startRun(pack);
  assert.equal(start.pending.kind, 'text');
  const result = step(pack, start.state, {
    kind: 'text',
    text: '一二三四五六七八',
    answer: { ok: true, data: { verdict: 'yes', reply: '是的' } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.state.vars.answer, '一二三四五', 'input truncated to turn.max_chars');
  assert.equal(result.state.vars.verdict, 'yes');
  assert.equal(result.state.vars.reply, '是的');
  assert.deepEqual(result.narration, ['主持人：是的']);
});

test('ask failures (invalid JSON / missing / enum miss / extra key) take on_error', () => {
  const pack = makePack((p) => {
    p.vars.verdict = { type: 'string', init: '', scope: 'public', enum: ['yes', 'no'] };
    p.scenes.a = {
      turn: {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['verdict'],
              properties: { verdict: { enum: ['yes', 'no'] } },
            },
            bind: [{ var: 'verdict', path: 'verdict' }],
            then: [{ op: 'narrate', text: 'ok' }],
            on_error: [{ op: 'narrate', text: 'err' }],
          },
        },
      },
    };
  });
  const start = startRun(pack);
  const cases = [
    { kind: 'text', text: 'q' },
    { kind: 'text', text: 'q', answer: { ok: false, error: 'timeout' } },
    { kind: 'text', text: 'q', answer: { ok: true, data: { verdict: 'maybe' } } },
    { kind: 'text', text: 'q', answer: { ok: true, data: { verdict: 'yes', extra: 1 } } },
    { kind: 'text', text: 'q', answer: { ok: true, data: null } },
  ];
  for (const input of cases) {
    const result = step(pack, start.state, input);
    assert.equal(result.ok, true, JSON.stringify(input));
    assert.deepEqual(result.narration, ['err'], JSON.stringify(input));
    assert.equal(result.state.vars.verdict, '');
  }
});

test('bindings are atomic: one bad binding applies none of them', () => {
  const pack = makePack((p) => {
    p.vars.verdict = { type: 'string', init: '', scope: 'public', enum: ['yes', 'no'] };
    p.vars.reply = { type: 'string', init: '', scope: 'public', max_chars: 30 };
    p.scenes.a = {
      turn: {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: {
              type: 'object',
              required: ['verdict', 'reply'],
              properties: { verdict: { enum: ['yes', 'no'] }, reply: { type: 'string' } },
            },
            bind: [
              { var: 'verdict', path: 'verdict' },
              { var: 'reply', path: 'ghost' },
            ],
            on_error: [{ op: 'narrate', text: 'err' }],
          },
        },
      },
    };
  });
  const result = step(pack, startRun(pack).state, {
    kind: 'text',
    text: 'q',
    answer: { ok: true, data: { verdict: 'yes', reply: 'x' } },
  });
  assert.deepEqual(result.narration, ['err']);
  assert.equal(result.state.vars.verdict, '', 'first binding rolled back with the failing one');
});

test('bind mode push appends to a list', () => {
  const pack = makePack((p) => {
    p.vars.log = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 5 };
    p.scenes.a = {
      turn: {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: {
              type: 'object',
              required: ['line'],
              properties: { line: { type: 'string' } },
            },
            bind: [{ var: 'log', path: 'line', mode: 'push' }],
          },
        },
      },
    };
  });
  const result = step(pack, startRun(pack).state, {
    kind: 'text',
    text: 'q',
    answer: { ok: true, data: { line: '第一句' } },
  });
  assert.deepEqual(result.state.vars.log, ['第一句']);
});

test('text choice `match` turns a typed answer into a choice action', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      turn: { kind: 'text', max_chars: 20 },
      choices: [
        { id: 'quit', label: '退出', match: ['退出', 'q'], ops: [{ op: 'end', outcome: 'done' }] },
      ],
    };
  });
  const start = startRun(pack);
  const quit = step(pack, start.state, { kind: 'text', text: ' 退出 ' });
  assert.equal(quit.finished, true);
  assert.equal(quit.outcome, 'done');

  const stay = step(pack, start.state, { kind: 'text', text: '继续问' });
  assert.equal(stay.finished, false);
});

test('endings evaluate in order after a turn and the first match wins', () => {
  const pack = makePack((p) => {
    p.vars.a = { type: 'int', init: 1, scope: 'public', min: 0, max: 10 };
    p.endings = [
      { id: 'first', when: { left: 'a', op: 'eq', right: 1 } },
      { id: 'second', when: { left: 'a', op: 'eq', right: 1 } },
    ];
    p.outcomes = { first: { title: '一' }, second: { title: '二' } };
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal(result.finished, true);
  assert.equal(result.outcome, 'first');
});

test('a scene with no turn ends instead of hanging', () => {
  const pack = makePack((p) => {
    p.scenes.a = { narration: '到此为止。' };
  });
  const start = startRun(pack);
  assert.equal(start.finished, true);
  assert.equal(start.reason, 'no-turn');
  assert.equal(start.pending, null);
});

test('a choice turn with every option filtered out ends instead of hanging', () => {
  const pack = makePack((p) => {
    p.scenes.a = {
      turn: { kind: 'choice' },
      choices: [{ id: 'locked', label: '锁住', when: { left: 'hp', op: 'lt', right: 0 } }],
    };
  });
  const start = startRun(pack);
  assert.equal(start.finished, true);
  assert.equal(start.reason, 'no-choices');
});

test('a round with no living actors ends instead of hanging', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }];
    p.vars.target = { type: 'seat', init: 's1', scope: 'public' };
    p.scenes.a = {
      on_enter: [{ op: 'kill', var: 'target' }],
      turn: {
        kind: 'round',
        phases: [
          {
            id: 'p',
            actors: ['s1'],
            ask: { actor: 'host', prompt: 'x', schema: { type: 'object' } },
          },
        ],
      },
    };
  });
  const start = startRun(pack);
  assert.equal(start.finished, true);
  assert.equal(start.reason, 'no-actors');
});

test('step is pure: frozen input state, untouched input, new state object', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = [{ op: 'add', var: 'hp', by: 1 }];
  });
  const start = startRun(pack);
  deepFreeze(start.state);
  const before = JSON.stringify(start.state);
  const result = stepAuto(pack, start.state);
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(start.state), before);
  assert.notEqual(result.state, start.state);
  assert.equal(result.state.vars.hp, 6);
  assert.equal(start.state.vars.hp, 5);
  assert.equal(result.state.turn, 1);
});

test('the engine ignores `class` (A and C behave identically)', () => {
  const inputs = [
    { kind: 'text', text: '问一', answer: { ok: true, data: { verdict: 'no', reply: '不是' } } },
    { kind: 'text', text: '问二', answer: { ok: true, data: { verdict: 'no', reply: '无关' } } },
  ];
  const a = fixture('soup-sea-turtle.json');
  const c = { ...a, class: 'C' };
  const runA = runScript(engine, a, inputs, { seed: 3 });
  const runC = runScript(engine, c, inputs, { seed: 3 });
  assert.deepEqual({ ...runA.state, packHash: null }, { ...runC.state, packHash: null });
  assert.equal(
    JSON.stringify(runA.results.map((r) => r.narration)),
    JSON.stringify(runC.results.map((r) => r.narration)),
  );
});

test('full soup script: repeatable, and “solved” ends the run', () => {
  const pack = fixture('soup-sea-turtle.json');
  const inputs = [
    {
      kind: 'text',
      text: '他认识汤里的人吗？',
      answer: { ok: true, data: { verdict: 'yes', reply: '是' } },
    },
    {
      kind: 'text',
      text: '他以前出过海吗？',
      answer: { ok: true, data: { verdict: 'yes', reply: '是' } },
    },
    {
      kind: 'text',
      text: '他吃过人肉吗？',
      answer: { ok: true, data: { verdict: 'solved', reply: '你猜中了' } },
    },
  ];
  const one = runScript(engine, pack, inputs, { seed: 11 });
  const two = runScript(engine, pack, inputs, { seed: 11 });
  assert.equal(one.results.at(-1).finished, true);
  assert.equal(one.results.at(-1).outcome, 'solved');
  assert.deepEqual(one.state, two.state);
  assert.equal(one.state.vars.asked, 3);
});

test('reveal then give-up choice ends with the declared outcome', () => {
  const pack = fixture('soup-sea-turtle.json');
  const start = startRun(pack);
  const result = step(pack, start.state, { kind: 'choice', id: 'giveup' });
  assert.equal(result.ok, true);
  assert.equal(result.finished, true);
  assert.equal(result.outcome, 'giveup');
  assert.match(result.state.vars.answer, /海龟汤/);
  assert.match(result.narration.join('\n'), /海龟汤/);
});

test('a model int binding is clamped to the declared range, not rejected', () => {
  const pack = makePack((p) => {
    p.vars.n = { type: 'int', init: 0, scope: 'public', min: 0, max: 10 };
    p.scenes.a = {
      turn: {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } },
            bind: [{ var: 'n', path: 'n' }],
          },
        },
      },
    };
  });
  const high = step(pack, startRun(pack).state, {
    kind: 'text',
    text: 'q',
    answer: { ok: true, data: { n: 999 } },
  });
  assert.equal(high.state.vars.n, 10);
  const low = step(pack, startRun(pack).state, {
    kind: 'text',
    text: 'q',
    answer: { ok: true, data: { n: -5 } },
  });
  assert.equal(low.state.vars.n, 0);
});

test('binding a dead seat fails and takes on_error', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 's1' }, { id: 's2' }];
    p.vars.victim = { type: 'seat', init: 's1', scope: 'public' };
    p.vars.target = { type: 'seat', init: '', scope: 'public' };
    p.scenes.a = {
      on_enter: [{ op: 'kill', var: 'victim' }],
      turn: {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: {
              type: 'object',
              required: ['target'],
              properties: { target: { type: 'string' } },
            },
            bind: [{ var: 'target', path: 'target' }],
            on_error: [{ op: 'narrate', text: 'target is gone' }],
          },
        },
      },
    };
  });
  const start = startRun(pack);
  assert.equal(start.state.seats.s1.alive, false);
  const result = step(pack, start.state, {
    kind: 'text',
    text: 'q',
    answer: { ok: true, data: { target: 's1' } },
  });
  assert.equal(result.state.vars.target, '');
  assert.deepEqual(result.narration, ['target is gone']);
});

test('reveal also works from a seat-scoped variable', () => {
  const pack = makePack((p) => {
    p.players.seats = [{ id: 'p3' }];
    p.vars.seerResult = { type: 'string', init: 'wolf', scope: 'seat:p3', max_chars: 20 };
    p.vars.publicResult = { type: 'string', init: '', scope: 'public', max_chars: 20 };
    p.scenes.a = {
      on_enter: [{ op: 'reveal', from: 'seerResult', to: 'publicResult' }],
      turn: { kind: 'auto' },
    };
  });
  assert.equal(startRun(pack).state.vars.publicResult, 'wolf');
});

test('rendered narration is capped even with big variables', () => {
  const pack = makePack((p) => {
    p.vars.long = { type: 'string', init: '雨'.repeat(500), scope: 'public', max_chars: 500 };
    p.scenes.a.turn.then = [
      { op: 'narrate', text: Array.from({ length: 12 }, () => '{{long}}').join('') },
    ];
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.equal([...result.narration[0]].length, 2000);
});

test('pop on an empty list is a no-op', () => {
  const pack = makePack((p) => {
    p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 5 };
    p.scenes.a.turn.then = [{ op: 'pop', var: 'bag' }];
  });
  const result = stepAuto(pack, startRun(pack).state);
  assert.deepEqual(result.state.vars.bag, []);
  assert.equal(
    result.events.some((event) => event.type === 'warn'),
    false,
  );
});

test('set accepts a non-empty array literal on a list variable', () => {
  const pack = makePack((p) => {
    p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string', max_items: 5 };
    p.scenes.a.turn.then = [{ op: 'set', var: 'bag', value: ['a', 'b'] }];
  });
  assert.deepEqual(stepAuto(pack, startRun(pack).state).state.vars.bag, ['a', 'b']);
});
