/**
 * Shared generic checks for every classic-100 `scripts/specs/<id>.spec.mjs`.
 *
 * Each spec test writes its own rule assertions and then calls
 * `runSpecSuite({ spec, replay, pick, ... })`, which runs the checks that must
 * hold for every game: meta shape, seeded determinism, JSON round-trip,
 * purity of `reduce`, 2000-step fuzz, replay round-trip and state-hash
 * stability. Nothing in here knows anything about a particular game.
 */
import assert from 'node:assert/strict';

import { hashState } from '../../src/kernel/hash.ts';
import { createRng } from '../../src/kernel/rng.ts';

const FAMILIES = ['board', 'cards', 'puzzle', 'arcade', 'word', 'casual'];
const MODES = ['solo', 'hotseat', 'vs-ai'];

/** Deep structural clone through JSON — also proves the value is round-trippable. */
export const jsonClone = (v) => JSON.parse(JSON.stringify(v));

export function runSpecSuite({
  spec,
  replay,
  pick,
  id,
  family,
  seed = 20261223,
  opts = { mode: 'solo', difficulty: 2 },
  fuzzSteps = 2000,
}) {
  // ------------------------------------------------------------ meta checks
  const meta = spec.meta;
  assert.equal(meta.id, id, 'meta.id must match the file id');
  assert.equal(meta.slug, id, 'meta.slug must match the file id (unique URL slug)');
  assert.equal(meta.family, family, `meta.family must be ${family}`);
  assert.ok(FAMILIES.includes(meta.family), 'meta.family must be a known family');
  assert.ok(typeof meta.titleZh === 'string' && meta.titleZh.length > 0, 'titleZh is required');
  assert.ok(typeof meta.titleEn === 'string' && meta.titleEn.length > 0, 'titleEn is required');
  assert.ok(Array.isArray(meta.tags) && meta.tags.length > 0, 'tags are required');
  assert.ok(meta.players === 1 || meta.players === 2, 'players must be 1 or 2');
  assert.ok(Array.isArray(meta.modes) && meta.modes.length > 0, 'modes are required');
  for (const m of meta.modes) assert.ok(MODES.includes(m), `unknown mode ${m}`);
  assert.ok(Number.isInteger(meta.version) && meta.version >= 1, 'version must be a positive int');
  assert.ok(typeof meta.icon === 'string' && meta.icon.length > 0, 'icon is required');
  assert.ok([1, 2, 3].includes(meta.difficulty), 'meta.difficulty must be 1..3');
  assert.ok(meta.durationMin > 0, 'durationMin must be > 0');
  assert.ok(typeof spec.create === 'function' && typeof spec.reduce === 'function', 'create/reduce');
  assert.ok(typeof spec.view === 'function', 'view is required');

  // --------------------------------------------------- seeded determinism
  const a = spec.create(seed, opts);
  const b = spec.create(seed, opts);
  assert.deepEqual(jsonClone(a), jsonClone(b), 'create must be deterministic for a seed');
  assert.deepEqual(jsonClone(a), a, 'create state must survive a JSON round-trip');
  assert.equal(hashState(a), hashState(jsonClone(a)), 'hashState must agree across a round-trip');

  // ------------------------------------------------------------ view sanity
  const v = spec.view(a);
  assert.ok(v && typeof v.kind === 'string', 'view must return a tagged view');
  assert.deepEqual(jsonClone(v), v, 'view must be JSON round-trippable');

  // ----------------------------------------------------------------- fuzz
  const rng = createRng(seed);
  let state = a;
  const log = [];
  let committed = 0;
  let invalidSeen = 0;
  let over = false;
  for (let i = 0; i < fuzzSteps; i += 1) {
    if (over) break;
    const before = jsonClone(state);
    const action = pick(state, rng, i);
    if (action === null || action === undefined) break;
    const step = spec.reduce(state, action, { tick: i });
    assert.ok(step && typeof step === 'object', 'reduce must return a StepResult');
    assert.ok(Array.isArray(step.events), 'StepResult.events must be an array');
    assert.deepEqual(jsonClone(state), before, 'reduce must not mutate its input state');
    if (step.invalid) {
      invalidSeen += 1;
      assert.deepEqual(jsonClone(step.state), before, 'an invalid action must leave the state unchanged');
      continue;
    }
    assert.deepEqual(jsonClone(step.state), step.state, 'state after reduce must be JSON round-trippable');
    assert.equal(hashState(step.state), hashState(jsonClone(step.state)), 'hashState agrees after round-trip');
    state = step.state;
    log.push(action);
    committed += 1;
    if (spec.outcome && spec.outcome(state) !== null) over = true;
    // The view of every reachable state must be serialisable too.
    assert.deepEqual(jsonClone(spec.view(state)), spec.view(state), 'view must stay round-trippable');
  }
  assert.ok(committed > 0, 'fuzz must commit at least one legal action');
  assert.ok(committed + invalidSeen > 0, 'fuzz must attempt actions');

  // ------------------------------------------------------ replay round-trip
  assert.equal(typeof replay, 'function', 'a replay helper is required');
  const replayed = replay(log, { seed, ...opts });
  assert.deepEqual(jsonClone(replayed), jsonClone(state), 'replaying the action log must rebuild the state');

  // --------------------------------------------------------- hash stability
  const h1 = hashState(state);
  const h2 = hashState(jsonClone(state));
  assert.equal(h1, h2, 'state hash must be stable across a JSON round-trip');
  assert.ok(typeof h1 === 'string' || typeof h1 === 'number', 'hashState must return a scalar');

  return { committed, invalidSeen, state };
}
