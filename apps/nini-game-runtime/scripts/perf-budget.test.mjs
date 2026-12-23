#!/usr/bin/env node
/**
 * T1338 — perf budget table + verdict logic for NGE v3 (design §4.1–4.3).
 *
 *   node apps/nini-game-runtime/scripts/perf-budget.test.mjs
 *
 * Pins the numbers the design doc promises (120Hz = 8.33ms frame / 3.5ms CPU /
 * 2.5ms render / 7.5ms GPU / <1% dropped, etc.), exercises the degrade ladder,
 * statically checks the built-in demo scenes against the scene budget, and
 * asserts the GDScript constants in `src/nge/constants.gd` match this JS table
 * (the device reads the GDScript copy; CI reads this one).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REFRESH_RATE,
  DEGRADE_LADDER,
  PERF_BUDGETS,
  PLATFORM_TARGETS,
  PRIMITIVE_TRIANGLES,
  REFRESH_RATES,
  SCENE_BUDGETS,
  applyVerdict,
  budgetFor,
  checkSceneBudget,
  chooseRefreshRate,
  evaluatePerfSample,
  nextDegrade,
  nextLowerRate,
  qualityFromSteps,
} from './lib/perf-budget.mjs';
import { constLiterals } from './lib/godot-project.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');
const constantsText = readFileSync(path.join(runtimeRoot, 'src', 'nge', 'constants.gd'), 'utf8');

test('budget numbers match design §4.1 (120Hz / 90Hz / 72Hz + platform targets)', () => {
  assert.deepEqual(REFRESH_RATES, [72, 90, 120]);
  assert.equal(DEFAULT_REFRESH_RATE, 72);
  assert.deepEqual(PERF_BUDGETS[120], {
    frameMs: 8.33,
    cpuMs: 3.5,
    renderMs: 2.5,
    gpuMs: 7.5,
    maxDroppedRatio: 0.01,
  });
  assert.deepEqual(PERF_BUDGETS[90], {
    frameMs: 11.11,
    cpuMs: 4.5,
    renderMs: 3.5,
    gpuMs: 10.0,
    maxDroppedRatio: 0.02,
  });
  assert.deepEqual(PERF_BUDGETS[72], {
    frameMs: 13.89,
    cpuMs: 6.0,
    renderMs: 4.5,
    gpuMs: 12.0,
    maxDroppedRatio: 0.03,
  });
  assert.equal(PERF_BUDGETS[120].frameMs <= Math.round((1000 / 120) * 100) / 100, true);
  assert.equal(PERF_BUDGETS[90].frameMs <= Math.round((1000 / 90) * 100) / 100, true);
  assert.equal(PERF_BUDGETS[72].frameMs <= Math.round((1000 / 72) * 100) / 100, true);
  // desktop keeps 120fps / 60fps floor, mobile has memory ceilings, web first frame <= 2s
  assert.equal(PLATFORM_TARGETS.desktop.frameMs[60], 16.6);
  assert.equal(PLATFORM_TARGETS.mobile.memoryMb3d, 350);
  assert.equal(PLATFORM_TARGETS.mobile.memoryMb2d, 180);
  assert.equal(PLATFORM_TARGETS.web.firstFrameSeconds, 2);
  assert.equal(PLATFORM_TARGETS.pico.droppedRatioMax, 0.01);
  assert.equal(budgetFor(999), PERF_BUDGETS[72], 'unknown rate falls back to the 72Hz floor');
});

test('chooseRefreshRate picks the highest supported rate not above the preferred cap', () => {
  assert.equal(chooseRefreshRate([120, 90, 72], 120), 120);
  assert.equal(chooseRefreshRate([90, 72], 120), 90);
  assert.equal(chooseRefreshRate([72], 120), 72);
  assert.equal(chooseRefreshRate([120, 90, 72], 90), 90);
  assert.equal(chooseRefreshRate([120, 90, 72], 72), 72);
  assert.equal(chooseRefreshRate([120], 60), 72, 'nothing <= preferred -> 72Hz floor');
  assert.equal(chooseRefreshRate([], 120), 72);
  assert.equal(nextLowerRate(120), 90);
  assert.equal(nextLowerRate(90), 72);
  assert.equal(nextLowerRate(72), 0);
});

test('evaluatePerfSample reports within-budget vs frame/cpu/render/gpu/dropped misses', () => {
  const ok = evaluatePerfSample(
    { frame_ms: 7.9, cpu_ms: 3.0, render_ms: 2.0, gpu_ms: 7.0, dropped_ratio: 0.005 },
    120,
  );
  assert.deepEqual(ok, { within: true, issues: [], downgrade_to: 0 });

  const frameMiss = evaluatePerfSample({ frame_ms: 9.0 }, 120);
  assert.equal(frameMiss.within, false);
  assert.equal(frameMiss.downgrade_to, 90);
  assert.match(frameMiss.issues[0], /frame 9\.00ms > 8\.33ms/);

  const cpuMiss = evaluatePerfSample({ frame_ms: 7.0, cpu_ms: 4.0 }, 120);
  assert.equal(cpuMiss.within, false);
  assert.match(cpuMiss.issues.join(' '), /cpu 4\.00ms > 3\.5ms/);

  const renderMiss = evaluatePerfSample({ frame_ms: 7.0, render_ms: 3.0 }, 120);
  assert.equal(renderMiss.within, false);
  assert.match(renderMiss.issues.join(' '), /render 3\.00ms > 2\.5ms/);

  const gpuMiss = evaluatePerfSample({ frame_ms: 7.0, gpu_ms: 8.0 }, 120);
  assert.equal(gpuMiss.within, false);
  assert.match(gpuMiss.issues.join(' '), /gpu 8\.00ms > 7\.5ms/);

  const droppedMiss = evaluatePerfSample({ frame_ms: 11.0, dropped_ratio: 0.05 }, 90);
  assert.equal(droppedMiss.within, false);
  assert.equal(droppedMiss.downgrade_to, 72);
  assert.match(droppedMiss.issues.join(' '), /dropped 0\.050 > 0\.02/);

  // the 72Hz floor has nowhere lower to go
  const floor = evaluatePerfSample({ frame_ms: 20.0 }, 72);
  assert.equal(floor.within, false);
  assert.equal(floor.downgrade_to, 0);
});

test('the degrade ladder lowers refresh first, then quality, then flags heat', () => {
  assert.deepEqual(DEGRADE_LADDER, [
    'shadows_off',
    'resolution_0.85',
    'resolution_0.7',
    'particles_off',
    'refresh_down',
  ]);
  let state = { refresh_rate: 120, steps: [], quality: 'high', heat_warning: false };
  const miss = evaluatePerfSample({ frame_ms: 9.5 }, 120);
  state = applyVerdict(state, miss);
  assert.equal(state.refresh_rate, 90);
  assert.deepEqual(state.steps, ['refresh_down']);
  assert.equal(state.quality, 'high');

  // a miss at 90 drops to 72
  state = applyVerdict(state, evaluatePerfSample({ frame_ms: 12.5 }, 90));
  assert.equal(state.refresh_rate, 72);
  assert.deepEqual(state.steps, ['refresh_down']);

  // at the 72Hz floor, misses walk the quality ladder one step at a time
  const miss72 = evaluatePerfSample({ frame_ms: 15.0 }, 72);
  state = applyVerdict(state, miss72);
  assert.deepEqual(state.steps, ['refresh_down', 'shadows_off']);
  assert.equal(state.quality, 'medium');
  state = applyVerdict(state, miss72);
  assert.deepEqual(state.steps, ['refresh_down', 'shadows_off', 'resolution_0.85']);
  assert.equal(state.quality, 'medium');
  state = applyVerdict(state, miss72);
  assert.deepEqual(state.steps, [
    'refresh_down',
    'shadows_off',
    'resolution_0.85',
    'resolution_0.7',
  ]);
  assert.equal(state.quality, 'low');
  state = applyVerdict(state, miss72);
  assert.deepEqual(state.steps, [
    'refresh_down',
    'shadows_off',
    'resolution_0.85',
    'resolution_0.7',
    'particles_off',
  ]);
  assert.ok(state.steps.length <= DEGRADE_LADDER.length);
  // the ladder is spent: one more miss raises the heat warning
  state = applyVerdict(state, miss72);
  assert.equal(state.heat_warning, true);

  // a good sample changes nothing
  const good = applyVerdict(
    { refresh_rate: 120, steps: [], quality: 'high', heat_warning: true },
    evaluatePerfSample({ frame_ms: 7.0 }, 120),
  );
  assert.equal(good.heat_warning, false);
  assert.equal(good.refresh_rate, 120);

  assert.equal(nextDegrade(''), 'shadows_off');
  assert.equal(nextDegrade('resolution_0.7'), 'particles_off');
  assert.equal(nextDegrade('refresh_down'), '');
  assert.equal(qualityFromSteps([]), 'high');
  assert.equal(qualityFromSteps(['shadows_off']), 'medium');
  assert.equal(qualityFromSteps(['resolution_0.7']), 'low');
});

test('scene budget flags every over-budget dimension and the built-in scenes pass', () => {
  assert.deepEqual(SCENE_BUDGETS, {
    maxTriangles: 250000,
    maxMaterials: 48,
    maxDrawCalls: 180,
    maxParticles: 256,
    maxLights: 4,
    maxPostFx: 2,
  });
  assert.equal(PRIMITIVE_TRIANGLES.box, 12);
  assert.equal(PRIMITIVE_TRIANGLES.sphere, 960);

  const scene = (entities, extra = {}) => ({ dsl: 'nge.scene/1', entities, ...extra });
  assert.deepEqual(checkSceneBudget(scene([{ id: 'a', mesh: 'box' }])), []);
  assert.deepEqual(checkSceneBudget({}), ['scene.entities must be an array']);

  const triangles = checkSceneBudget(scene([{ id: 'big', mesh: 'box', triangles: 250001 }]));
  assert.match(triangles.join(' '), /triangles 250001 > 250000/);

  const draws = checkSceneBudget(
    scene(Array.from({ length: 181 }, (_, i) => ({ id: `b${i}`, mesh: 'box' }))),
  );
  assert.match(draws.join(' '), /draw calls 181 > 180/);

  const materials = checkSceneBudget(
    scene(
      Array.from({ length: 49 }, (_, i) => ({
        id: `m${i}`,
        mesh: 'box',
        color: `#0000${String(i).padStart(2, '0')}`,
      })),
    ),
  );
  assert.match(materials.join(' '), /materials 49 > 48/);

  const lights = checkSceneBudget(
    scene(Array.from({ length: 5 }, (_, i) => ({ id: `l${i}`, light: '#ffffff' }))),
  );
  assert.match(lights.join(' '), /lights 5 > 4/);

  const particles = checkSceneBudget(scene([{ id: 'p', particles: 300 }]));
  assert.match(particles.join(' '), /particles 300 > 256/);

  const postFx = checkSceneBudget(
    scene([{ id: 'a', mesh: 'box' }], { post_fx: ['bloom', 'ssao', 'dof'] }),
  );
  assert.match(postFx.join(' '), /post-fx 3 > 2/);

  // the two built-in demo packs must fit the budget on every entity they ship
  for (const id of [
    'com.nini.demo.blocks',
    'com.nini.demo.vr-screen',
    'com.nini.game.zhaoyun-rescue',
    'com.nini.game.copper-bay',
  ]) {
    const sceneDoc = JSON.parse(
      readFileSync(path.join(runtimeRoot, 'builtin_packs', id, 'scenes', 'main.json'), 'utf8'),
    );
    assert.deepEqual(checkSceneBudget(sceneDoc), [], `${id} over scene budget`);
  }
});

test('GDScript constants.gd mirrors the JS perf table (device + CI cannot drift)', () => {
  const constants = constLiterals(constantsText);
  assert.equal(constants.DEFAULT_REFRESH_RATE, DEFAULT_REFRESH_RATE);
  assert.equal(constants.ENGINE_VERSION, '1.0.0');

  const ratesMatch = /const REFRESH_RATES := \[([^\]]*)\]/.exec(constantsText);
  assert.ok(ratesMatch);
  assert.deepEqual(
    ratesMatch[1]
      .split(',')
      .map((item) => Number(item.trim()))
      .filter((n) => !Number.isNaN(n)),
    REFRESH_RATES,
  );

  const budgetBlock = /const PERF_BUDGETS := \{([\s\S]*?)\n\}/.exec(constantsText);
  assert.ok(budgetBlock, 'PERF_BUDGETS literal not found');
  for (const match of budgetBlock[1].matchAll(/(\d+):\s*\{([^}]*)\}/g)) {
    const rate = Number(match[1]);
    const values = {};
    for (const pair of match[2].matchAll(/"([a-z_]+)":\s*([0-9.]+)/g))
      values[pair[1]] = Number(pair[2]);
    assert.deepEqual(
      values,
      {
        frame_ms: PERF_BUDGETS[rate].frameMs,
        cpu_ms: PERF_BUDGETS[rate].cpuMs,
        render_ms: PERF_BUDGETS[rate].renderMs,
        gpu_ms: PERF_BUDGETS[rate].gpuMs,
        max_dropped_ratio: PERF_BUDGETS[rate].maxDroppedRatio,
      },
      `PERF_BUDGETS[${rate}] drifted between constants.gd and perf-budget.mjs`,
    );
  }

  const sceneBlock = /const SCENE_BUDGETS := \{([\s\S]*?)\n\}/.exec(constantsText);
  assert.ok(sceneBlock, 'SCENE_BUDGETS literal not found');
  const gdScene = {};
  for (const pair of sceneBlock[1].matchAll(/"max_([a-z_]+)":\s*(\d+)/g)) {
    gdScene[pair[1]] = Number(pair[2]);
  }
  assert.deepEqual(gdScene, {
    triangles: SCENE_BUDGETS.maxTriangles,
    materials: SCENE_BUDGETS.maxMaterials,
    draw_calls: SCENE_BUDGETS.maxDrawCalls,
    particles: SCENE_BUDGETS.maxParticles,
    lights: SCENE_BUDGETS.maxLights,
    post_fx: SCENE_BUDGETS.maxPostFx,
  });

  const ladderBlock = /const DEGRADE_LADDER := \[([\s\S]*?)\n\]/.exec(constantsText);
  assert.ok(ladderBlock);
  assert.deepEqual(
    [...ladderBlock[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]),
    DEGRADE_LADDER,
  );

  const primBlock = /const PRIMITIVE_TRIANGLES := \{([\s\S]*?)\n\}/.exec(constantsText);
  assert.ok(primBlock);
  const gdPrim = {};
  for (const pair of primBlock[1].matchAll(/"([a-z]+)":\s*(\d+)/g))
    gdPrim[pair[1]] = Number(pair[2]);
  assert.deepEqual(gdPrim, PRIMITIVE_TRIANGLES);

  // perf_governor.gd must keep the same degrade ladder copy
  const governorText = readFileSync(
    path.join(runtimeRoot, 'src', 'nge', 'perf_governor.gd'),
    'utf8',
  );
  assert.ok(
    governorText.includes(
      'const LADDER := ["shadows_off", "resolution_0.85", "resolution_0.7", "particles_off", "refresh_down"]',
    ),
  );
});
