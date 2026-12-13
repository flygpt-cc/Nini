#!/usr/bin/env node
/**
 * Shared helpers for the runtime test files.
 *
 * Every test file builds the real TypeScript once (`_build.mjs`) and drives the
 * compiled package — no mocks of the engine itself, only scripted inputs.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPackage, loadPackage, loadPacks } from './_build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(here, '..', 'fixtures');

export function loadEngine() {
  const outDir = buildPackage();
  const pkg = loadPackage(outDir);
  pkg.__outDir = outDir;
  return pkg;
}

export { loadPacks };

export function fixture(name) {
  return JSON.parse(readFileSync(path.join(fixtureDir, name), 'utf8'));
}

/** Deep clone through JSON — packs are JSON by definition. */
export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Build a pack from the minimal valid skeleton plus a mutator. */
export function makePack(mutate) {
  const pack = {
    dsl: 'nini.game/1',
    id: 'test-pack',
    version: 1,
    class: 'B',
    title: '测试包',
    players: { min: 1, max: 1, seats: [] },
    vars: {
      hp: { type: 'int', init: 5, scope: 'public', min: 0, max: 10 },
    },
    start: 'a',
    scenes: {
      a: {
        narration: '开始。',
        turn: { kind: 'auto' },
      },
    },
    outcomes: {
      done: { title: '结束', text: '结束。', tone: 'neutral' },
    },
    endings: [],
  };
  if (mutate) mutate(pack);
  return pack;
}

export function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/** Drive a run with a scripted list of inputs and return every step result. */
export function runScript(engine, pack, inputs, options = {}) {
  const start = engine.startRun(pack, options);
  const results = [start];
  let state = start.state;
  for (const input of inputs) {
    const result = engine.step(pack, state, input, options.rng);
    results.push(result);
    if (!result.ok) break;
    state = result.state;
  }
  return { start, results, state };
}

export function issuePaths(result) {
  return result.issues.map((issue) => issue.path);
}

export function hasIssue(result, pathPrefix) {
  return result.issues.some(
    (issue) =>
      issue.path === pathPrefix ||
      issue.path.startsWith(`${pathPrefix}.`) ||
      issue.path.startsWith(`${pathPrefix}[`),
  );
}

export const TURN = (kind = 'auto', extra = {}) => ({ kind, ...extra });
