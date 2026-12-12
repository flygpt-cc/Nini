#!/usr/bin/env node
/**
 * Pack validation tests — the safety boundary of `nini.game/1`.
 *
 *   node packages/nini-game-runtime/scripts/pack.test.mjs
 *
 * The design doc (§3.1, §3.2, §3.3, §7.6) says a pack is *data*: no code, no
 * regex, no I/O, bounded sizes and a closed op set. Each block below pins one
 * of those promises, including the negative cases (a validator that only
 * accepts good input is not a validator).
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { fixture, hasIssue, loadEngine, makePack } from './_helpers.mjs';

const engine = loadEngine();
test.after(() => rmSync(engine.__outDir, { recursive: true, force: true }));

const { validatePack, LIMITS, PackError, assertValidPack } = engine;

function reject(pack, pathPrefix) {
  const result = validatePack(pack);
  assert.equal(result.ok, false, `expected rejection, got ok for ${JSON.stringify(pack.id)}`);
  assert.ok(result.issues.length > 0);
  if (pathPrefix) {
    assert.ok(
      hasIssue(result, pathPrefix),
      `expected an issue under "${pathPrefix}", got: ${result.issues.map((i) => `${i.path}: ${i.message}`).join(' | ')}`,
    );
  }
  return result;
}

function accept(pack) {
  const result = validatePack(pack);
  assert.equal(
    result.ok,
    true,
    `expected acceptance, got: ${result.issues.map((i) => `${i.path}: ${i.message}`).join(' | ')}`,
  );
  return result;
}

test('accepts the two design-doc example packs verbatim', () => {
  accept(fixture('soup-sea-turtle.json'));
  accept(fixture('werewolf-6.json'));
});

test('accepts the minimal skeleton', () => {
  accept(makePack());
});

test('rejects every missing required top-level field', () => {
  for (const field of [
    'dsl',
    'id',
    'version',
    'class',
    'title',
    'players',
    'vars',
    'start',
    'scenes',
  ]) {
    const pack = makePack();
    delete pack[field];
    reject(pack, field);
  }
});

test('rejects unknown top-level fields', () => {
  reject(
    makePack((p) => {
      p.script = 'alert(1)';
    }),
    'script',
  );
  reject(
    makePack((p) => {
      p.pattern = '.*';
    }),
    'pattern',
  );
});

test('rejects a wrong dsl token, id shape, version and class', () => {
  reject(
    makePack((p) => {
      p.dsl = 'nini.game/2';
    }),
    'dsl',
  );
  reject(
    makePack((p) => {
      p.id = 'AB';
    }),
    'id',
  );
  reject(
    makePack((p) => {
      p.id = 'a'.repeat(65);
    }),
    'id',
  );
  reject(
    makePack((p) => {
      p.version = 0;
    }),
    'version',
  );
  reject(
    makePack((p) => {
      p.version = 1.5;
    }),
    'version',
  );
  reject(
    makePack((p) => {
      p.class = 'F';
    }),
    'class',
  );
});

test('enforces title / tagline / objective / mood / tags bounds', () => {
  reject(
    makePack((p) => {
      p.title = '字'.repeat(31);
    }),
    'title',
  );
  reject(
    makePack((p) => {
      p.tagline = '字'.repeat(71);
    }),
    'tagline',
  );
  reject(
    makePack((p) => {
      p.objective = '字'.repeat(81);
    }),
    'objective',
  );
  reject(
    makePack((p) => {
      p.mood = '字'.repeat(201);
    }),
    'mood',
  );
  reject(
    makePack((p) => {
      p.tags = Array(7).fill('x');
    }),
    'tags',
  );
  reject(
    makePack((p) => {
      p.tags = ['x'.repeat(11)];
    }),
    'tags',
  );
  reject(
    makePack((p) => {
      p.minutes = 0;
    }),
    'minutes',
  );
  reject(
    makePack((p) => {
      p.difficulty = 'brutal';
    }),
    'difficulty',
  );
  reject(
    makePack((p) => {
      p.locale = 'fr';
    }),
    'locale',
  );
});

test('validates model_policy / estimate blocks', () => {
  reject(
    makePack((p) => {
      p.estimate = { turns: 0 };
    }),
    'estimate.turns',
  );
  reject(
    makePack((p) => {
      p.estimate = { chars_per_call: 100 };
    }),
    'estimate.chars_per_call',
  );
  reject(
    makePack((p) => {
      p.model_policy = { calls_cap: 0 };
    }),
    'model_policy.calls_cap',
  );
  reject(
    makePack((p) => {
      p.model_policy = { concurrency: 7 };
    }),
    'model_policy.concurrency',
  );
  reject(
    makePack((p) => {
      p.model_policy = { on_error: 'retry' };
    }),
    'model_policy.on_error',
  );
  reject(
    makePack((p) => {
      p.model_policy = { extra: 1 };
    }),
    'model_policy.extra',
  );
});

test('validates the players block', () => {
  reject(
    makePack((p) => {
      p.players = { min: 3, max: 1 };
    }),
    'players',
  );
  reject(
    makePack((p) => {
      p.players = { min: 1, max: 9 };
    }),
    'players.max',
  );
  reject(
    makePack((p) => {
      p.players.seats = Array.from({ length: 9 }, (_, i) => ({ id: `s${i}` }));
    }),
    'players.seats',
  );
  reject(
    makePack((p) => {
      p.players.seats = [{ id: 's1' }, { id: 's1' }];
    }),
    'players.seats',
  );
  reject(
    makePack((p) => {
      p.players.seats = [{ id: 'Seat' }];
    }),
    'players.seats',
  );
  reject(
    makePack((p) => {
      p.players.seats = [{ id: 's1', name: '名'.repeat(21) }];
    }),
    'players.seats',
  );
});

test('rejects more than LIMITS.vars variables', () => {
  const pack = makePack((p) => {
    p.vars = {};
    for (let i = 0; i < LIMITS.vars + 1; i += 1) {
      p.vars[`v${i}`] = { type: 'int', init: 0, scope: 'public' };
    }
  });
  reject(pack, 'vars');
});

test('validates variable declarations (type / init / scope / bounds)', () => {
  reject(
    makePack((p) => {
      p.vars.x = { type: 'float', init: 0, scope: 'public' };
    }),
    'vars.x.type',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'int', init: 'x', scope: 'public' };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'int', init: 1.5, scope: 'public' };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'int', init: 5, scope: 'public', min: 0, max: 3 };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'bool', init: 1, scope: 'public' };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'string', init: 'a', scope: 'public', max_chars: 2, enum: ['b'] };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'string', init: 'a', scope: 'carrier' };
    }),
    'vars.x.scope',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'string', init: 'a', scope: 'seat:ghost' };
    }),
    'vars.x.scope',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'list', init: ['a', 1], scope: 'public', of: 'string' };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'list', init: ['a'], scope: 'public', of: 'string', max_items: 0 };
    }),
    'vars.x.max_items',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'seat', init: 'ghost', scope: 'public' };
    }),
    'vars.x.init',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'int', init: 0, scope: 'public', enum: ['a'] };
    }),
    'vars.x.enum',
  );
  reject(
    makePack((p) => {
      p.vars.x = { type: 'int', init: 0, scope: 'public', of: 'string' };
    }),
    'vars.x.of',
  );
});

test('lets an enum variable keep the empty-string "unset" init', () => {
  accept(
    makePack((p) => {
      p.vars.verdict = { type: 'string', init: '', scope: 'public', enum: ['yes', 'no'] };
    }),
  );
});

test('rejects runtime-reserved variable names', () => {
  for (const name of ['input', 'my_name', 'my_role', 'teammates', 'alive_names']) {
    reject(
      makePack((p) => {
        p.vars[name] = { type: 'string', init: '', scope: 'public' };
      }),
      `vars.${name}`,
    );
  }
  reject(
    makePack((p) => {
      p.vars['#alive:wolf'] = { type: 'int', init: 0, scope: 'public' };
    }),
    'vars',
  );
});

test('rejects an unknown start scene and bad scenes container', () => {
  reject(
    makePack((p) => {
      p.start = 'nowhere';
    }),
    'start',
  );
  reject(
    makePack((p) => {
      p.scenes = {};
    }),
    'scenes',
  );
});

test('rejects more than LIMITS.scenes scenes', () => {
  const pack = makePack((p) => {
    p.scenes = {};
    for (let i = 0; i < LIMITS.scenes + 1; i += 1) {
      p.scenes[`s${i}`] = { turn: { kind: 'auto' } };
    }
  });
  reject(pack, 'scenes');
});

test('rejects unknown scene fields and oversized narration', () => {
  reject(
    makePack((p) => {
      p.scenes.a.hidden = true;
    }),
    'scenes.a.hidden',
  );
  reject(
    makePack((p) => {
      p.scenes.a.narration = '雨'.repeat(1201);
    }),
    'scenes.a.narration',
  );
});

test('validates turn shape and phase placement', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.kind = 'chat';
    }),
    'scenes.a.turn.kind',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.evil = 1;
    }),
    'scenes.a.turn.evil',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.max_chars = 0;
    }),
    'scenes.a.turn.max_chars',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = { kind: 'choice', phases: [{ id: 'p', actors: [], ask: {} }] };
    }),
    'scenes.a.turn.phases',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = { kind: 'round' };
    }),
    'scenes.a.turn.phases',
  );
  accept(
    makePack((p) => {
      p.players.seats = [{ id: 's1' }];
      p.scenes.a.turn = {
        kind: 'round',
        phases: [
          {
            id: 'p',
            actors: ['s1'],
            ask: { actor: 'host', prompt: 'x', schema: { type: 'object' } },
          },
        ],
      };
    }),
  );
  reject(
    makePack((p) => {
      p.players.seats = [{ id: 's1' }];
      p.scenes.a.turn = {
        kind: 'round',
        phases: [
          {
            id: 'p',
            actors: ['ghost'],
            ask: { actor: 'host', prompt: 'x', schema: { type: 'object' } },
          },
        ],
      };
    }),
    'scenes.a.turn.phases[0].actors',
  );
});

test('rejects a duplicate choice id across scene.choices and turn.choices', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn = { kind: 'text', choices: [{ id: 'go', label: '走' }] };
      p.scenes.a.choices = [{ id: 'go', label: '也走' }];
    }),
    'scenes.a.choices',
  );
});

test('validates choices', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn = { kind: 'choice' };
      p.scenes.a.choices = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, label: 'x' }));
    }),
    'scenes.a.choices',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = { kind: 'choice' };
      p.scenes.a.choices = [
        { id: 'c', label: 'x' },
        { id: 'c', label: 'y' },
      ];
    }),
    'scenes.a.choices',
  );
  reject(
    makePack((p) => {
      p.scenes.a.choices = [{ id: 'c', label: 'x'.repeat(41) }];
    }),
    'scenes.a.choices[0].label',
  );
});

test('rejects an ops array longer than LIMITS.opsPerTurn', () => {
  const pack = makePack((p) => {
    p.scenes.a.turn.then = Array.from({ length: LIMITS.opsPerTurn + 1 }, () => ({
      op: 'toggle',
      var: 'hp',
    }));
  });
  reject(pack, 'scenes.a.turn.then');
});

test('rejects a flattened op tree with more than LIMITS.opsPerTurn ops', () => {
  // 8 + 8 + branch is 17 executed-in-one-turn ops even though each array is <16.
  const leaf = Array.from({ length: 8 }, () => ({ op: 'toggle', var: 'hp' }));
  const pack = makePack((p) => {
    p.vars.hp = { type: 'bool', init: false, scope: 'public' };
    p.scenes.a.turn.then = [
      ...leaf,
      { op: 'branch', if: { left: 'hp', op: 'eq', right: false }, then: leaf, else: [] },
    ];
  });
  reject(pack, 'scenes.a.turn.then');
});

test('rejects branch nesting deeper than LIMITS.branchDepth', () => {
  const leaf = [{ op: 'toggle', var: 'hp' }];
  const pack = makePack((p) => {
    p.vars.hp = { type: 'bool', init: false, scope: 'public' };
    const pred = { left: 'hp', op: 'eq', right: false };
    let ops = leaf;
    for (let i = 0; i < LIMITS.branchDepth + 1; i += 1) {
      ops = [{ op: 'branch', if: pred, then: ops, else: [] }];
    }
    p.scenes.a.turn.then = ops;
  });
  reject(pack, 'scenes.a.turn.then');
});

test('rejects unknown ops, unknown op fields and an ask inside ops', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'exec', cmd: 'rm -rf /' }];
    }),
    'scenes.a.turn.then[0].op',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'add', var: 'hp', by: 1, expr: 'hp*2' }];
    }),
    'scenes.a.turn.then[0].expr',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'ask', actor: 'host' }];
    }),
    'scenes.a.turn.then[0].op',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'goto', scene: 'a', pattern: '.*' }];
    }),
    'scenes.a.turn.then[0].pattern',
  );
});

test('rejects ops that reference undeclared variables', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'add', var: 'ghost', by: 1 }];
    }),
    'scenes.a.turn.then[0].var',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'toggle', var: 'hp' }];
    }),
    'scenes.a.turn.then[0].var',
  );
  reject(
    makePack((p) => {
      p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string' };
      p.scenes.a.turn.then = [{ op: 'push', var: 'bag', value: 3 }];
    }),
    'scenes.a.turn.then[0].value',
  );
});

test('validates set values against the declared type (and allows [] on lists)', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'set', var: 'hp', value: 'full' }];
    }),
    'scenes.a.turn.then[0].value',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'set', var: 'hp', value: true }];
    }),
    'scenes.a.turn.then[0].value',
  );
  reject(
    makePack((p) => {
      p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string' };
      p.scenes.a.turn.then = [{ op: 'set', var: 'bag', value: 'one' }];
    }),
    'scenes.a.turn.then[0].value',
  );
  // §3.5 example 2 clears a list with `set ... value: []` — accepted on list vars.
  accept(
    makePack((p) => {
      p.vars.bag = { type: 'list', init: ['a'], scope: 'public', of: 'string' };
      p.scenes.a.turn.then = [{ op: 'set', var: 'bag', value: [] }];
    }),
  );
});

test('validates numeric op operands', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'add', var: 'hp', by: 1001 }];
    }),
    'scenes.a.turn.then[0].by',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'sub', var: 'hp', by: 1.5 }];
    }),
    'scenes.a.turn.then[0].by',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'roll', var: 'hp', dice: { count: 11, sides: 6 } }];
    }),
    'scenes.a.turn.then[0].dice',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'roll', var: 'hp', dice: { count: 1, sides: 1 } }];
    }),
    'scenes.a.turn.then[0].dice',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'pop', var: 'hp', index: 50 }];
    }),
    'scenes.a.turn.then[0].index',
  );
});

test('validates tally source and target types', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'tally', var: 'hp', from: 'ghost', agg: 'sum' }];
    }),
    'scenes.a.turn.then[0].from',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'tally', var: 'hp', from: 'hp', agg: 'sum' }];
    }),
    'scenes.a.turn.then[0].from',
  );
  reject(
    makePack((p) => {
      p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string' };
      p.scenes.a.turn.then = [{ op: 'tally', var: 'hp', from: 'bag', agg: 'mode' }];
    }),
    'scenes.a.turn.then[0].var',
  );
  reject(
    makePack((p) => {
      p.vars.bag = { type: 'list', init: [], scope: 'public', of: 'string' };
      p.scenes.a.turn.then = [{ op: 'tally', var: 'hp', from: 'bag', agg: 'average' }];
    }),
    'scenes.a.turn.then[0].agg',
  );
});

test('rejects goto to an unknown scene and narrative expressions', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'goto', scene: 'nowhere' }];
    }),
    'scenes.a.turn.then[0].scene',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'narrate', text: '{{hp + 1}}' }];
    }),
    'scenes.a.turn.then[0].text',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'narrate', text: '{{ghost}}' }];
    }),
    'scenes.a.turn.then[0].text',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'narrate', text: 'x'.repeat(801) }];
    }),
    'scenes.a.turn.then[0].text',
  );
});

test('validates reveal direction (hidden -> public, one way)', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'reveal', from: 'hp', to: 'hp2' }];
    }),
    'scenes.a.turn.then[0]',
  );
  reject(
    makePack((p) => {
      p.vars.secret = { type: 'string', init: 's', scope: 'host' };
      p.vars.answer = { type: 'string', init: '', scope: 'public' };
      p.vars.hidden2 = { type: 'string', init: '', scope: 'host' };
      p.scenes.a.turn.then = [{ op: 'reveal', from: 'secret', to: 'hidden2' }];
    }),
    'scenes.a.turn.then[0].to',
  );
});

test('validates kill targets', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'kill', var: 'hp' }];
    }),
    'scenes.a.turn.then[0].var',
  );
});

test('validates end outcomes and outcome/endings blocks', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'end', outcome: 'ghost' }];
    }),
    'scenes.a.turn.then[0].outcome',
  );
  reject(
    makePack((p) => {
      p.outcomes.done.tone = 'epic';
    }),
    'outcomes.done.tone',
  );
  reject(
    makePack((p) => {
      p.outcomes = {};
      for (let i = 0; i < 13; i += 1) p.outcomes[`o${i}`] = { title: 'x' };
    }),
    'outcomes',
  );
  reject(
    makePack((p) => {
      p.endings = Array.from({ length: 13 }, (_, i) => ({
        id: `e${i}`,
        when: { left: 'hp', op: 'eq', right: 1 },
      }));
    }),
    'endings',
  );
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e1', when: { left: 'hp', op: 'eq' } }];
    }),
    'endings[0].when',
  );
});

test('validates predicates per operator', () => {
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: 'hp', op: 'equals', right: 1 } }];
    }),
    'endings[0].when.op',
  );
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: 'hp', op: 'eq', right: 1, right_var: 'hp' } }];
    }),
    'endings[0].when',
  );
  reject(
    makePack((p) => {
      p.vars.bag = { type: 'string', init: 'a', scope: 'public' };
      p.endings = [{ id: 'e', when: { left: 'bag', op: 'lt', right: 1 } }];
    }),
    'endings[0].when',
  );
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: 'hp', op: 'starts_with', right: 'x' } }];
    }),
    'endings[0].when',
  );
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: '#alive:ghost', op: 'gte', right: 0 } }];
    }),
    'endings[0].when',
  );
  // `empty` is a unary predicate: an operand is a contradiction.
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: 'hp', op: 'empty', right: 0 } }];
    }),
    'endings[0].when',
  );
  accept(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: 'hp', op: 'empty' } }];
    }),
  );
});

test('validates right_var references', () => {
  reject(
    makePack((p) => {
      p.endings = [{ id: 'e', when: { left: 'hp', op: 'eq', right_var: 'ghost' } }];
    }),
    'endings[0].when.right_var',
  );
  accept(
    makePack((p) => {
      p.players.seats = [
        { id: 's1', team: 'a' },
        { id: 's2', team: 'a' },
        { id: 's3', team: 'b' },
      ];
      p.endings = [{ id: 'e', when: { left: '#alive:a', op: 'gte', right_var: '#alive:b' } }];
    }),
  );
});

test('rejects regex-bearing ask schemas and non-whitelisted schema keywords', () => {
  const packWithSchema = (schema) =>
    makePack((p) => {
      p.scenes.a.turn = {
        kind: 'text',
        handler: { kind: 'ask', ask: { actor: 'host', prompt: 'x', schema } },
      };
    });
  reject(
    packWithSchema({ type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } }),
    'scenes.a.turn.handler.ask.schema',
  );
  reject(
    packWithSchema({ type: 'object', anyOf: [{ type: 'string' }] }),
    'scenes.a.turn.handler.ask.schema',
  );
  reject(packWithSchema({ type: 'object', $ref: '#/x' }), 'scenes.a.turn.handler.ask.schema');
  reject(
    packWithSchema({ type: 'object', properties: { a: { type: 'string', format: 'uri' } } }),
    'scenes.a.turn.handler.ask.schema',
  );
  reject(
    packWithSchema({
      type: 'object',
      properties: { a: { type: 'string' } },
      additionalProperties: true,
    }),
    'scenes.a.turn.handler.ask.schema',
  );
  reject(
    packWithSchema({ type: 'object', properties: { ['__proto__']: { type: 'string' } } }),
    'scenes.a.turn.handler.ask.schema',
  );
});

test('validates ask prompt / bindings', () => {
  reject(
    makePack((p) => {
      p.scenes.a.turn = {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: { actor: 'host', prompt: 'x'.repeat(4001), schema: { type: 'object' } },
        },
      };
    }),
    'scenes.a.turn.handler.ask.prompt',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = {
        kind: 'text',
        handler: { kind: 'ask', ask: { actor: 'model', prompt: 'x', schema: { type: 'object' } } },
      };
    }),
    'scenes.a.turn.handler.ask.actor',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: { type: 'object' },
            bind: [{ var: 'ghost', path: 'a' }],
          },
        },
      };
    }),
    'scenes.a.turn.handler.ask.bind[0].var',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: { type: 'object' },
            bind: [{ var: 'hp', path: '../a' }],
          },
        },
      };
    }),
    'scenes.a.turn.handler.ask.bind[0].path',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn = {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: { type: 'object' },
            bind: [{ var: 'hp', path: 'a', mode: 'append' }],
          },
        },
      };
    }),
    'scenes.a.turn.handler.ask.bind[0].mode',
  );
});

test('rejects URLs, absolute paths and traversal in text fields', () => {
  reject(
    makePack((p) => {
      p.scenes.a.narration = '去 http://evil.example/x 看看';
    }),
    'scenes.a.narration',
  );
  reject(
    makePack((p) => {
      p.scenes.a.narration = '打开 /etc/passwd';
    }),
    'scenes.a.narration',
  );
  reject(
    makePack((p) => {
      p.scenes.a.narration = '文件在 C:\\Windows';
    }),
    'scenes.a.narration',
  );
  reject(
    makePack((p) => {
      p.tagline = 'javascript:alert(1)';
    }),
    'tagline',
  );
  reject(
    makePack((p) => {
      p.mood = '<script>alert(1)</script>';
    }),
    'mood',
  );
  reject(
    makePack((p) => {
      p.scenes.a.turn.then = [{ op: 'narrate', text: 'file:///etc/passwd' }];
    }),
    'scenes.a.turn.then[0].text',
  );
});

test('rejects control characters anywhere', () => {
  reject(
    makePack((p) => {
      p.scenes.a.narration = 'a\u0000b';
    }),
    'scenes.a.narration',
  );
});

test('rejects packs larger than LIMITS.packBytes', () => {
  const pack = makePack((p) => {
    p.scenes = {};
    for (let i = 0; i < LIMITS.scenes; i += 1) {
      p.scenes[`s${i}`] = { narration: '雨'.repeat(1200) };
    }
  });
  const result = reject(pack, 'pack');
  assert.ok(result.issues.some((issue) => issue.message.includes('KiB')));
});

test('enforces save / replay block shape', () => {
  reject(
    makePack((p) => {
      p.save = { auto_every_turns: 0 };
    }),
    'save.auto_every_turns',
  );
  reject(
    makePack((p) => {
      p.save = { max_points: 21 };
    }),
    'save.max_points',
  );
  reject(
    makePack((p) => {
      p.replay = { mode: 'live' };
    }),
    'replay.mode',
  );
});

test('assertValidPack throws a PackError carrying every issue', () => {
  assert.throws(
    () =>
      assertValidPack(
        makePack((p) => {
          p.class = 'Z';
          p.title = '';
        }),
      ),
    (error) =>
      error instanceof PackError && error.issues.length >= 2 && /title|class/.test(error.message),
  );
  const good = assertValidPack(fixture('soup-sea-turtle.json'));
  assert.equal(good.id, 'soup-sea-turtle');
});

test('validation is deterministic and does not mutate the input', () => {
  const pack = makePack();
  const before = JSON.stringify(pack);
  const first = validatePack(pack);
  const second = validatePack(pack);
  assert.deepEqual(first.issues, second.issues);
  assert.equal(JSON.stringify(pack), before);
});
