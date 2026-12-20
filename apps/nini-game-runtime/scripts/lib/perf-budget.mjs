/**
 * NGE perf budget table + verdict logic (design §4.1–4.3).
 *
 * JS mirror of `apps/nini-game-runtime/src/nge/perf_governor.gd` and the
 * `PERF_BUDGETS` / `SCENE_BUDGETS` constants in `src/nge/constants.gd`. The
 * GDScript side runs on the device; this copy lets CI (no Godot installed)
 * pin the numbers against the design doc and statically check built-in packs.
 * `perf-budget.test.mjs` asserts the GDScript literals match this table.
 */

export const REFRESH_RATES = [72, 90, 120];
export const DEFAULT_REFRESH_RATE = 72;

/** One-frame budgets per refresh rate (design §4.1). */
export const PERF_BUDGETS = {
  120: { frameMs: 8.33, cpuMs: 3.5, renderMs: 2.5, gpuMs: 7.5, maxDroppedRatio: 0.01 },
  90: { frameMs: 11.11, cpuMs: 4.5, renderMs: 3.5, gpuMs: 10.0, maxDroppedRatio: 0.02 },
  72: { frameMs: 13.89, cpuMs: 6.0, renderMs: 4.5, gpuMs: 12.0, maxDroppedRatio: 0.03 },
};

/** Non-XR platform targets from the same table (documentation + tests). */
export const PLATFORM_TARGETS = {
  pico: {
    refreshRates: [120, 90, 72],
    frameMs: { 120: 8.33, 90: 11.11, 72: 13.89 },
    droppedRatioMax: 0.01,
  },
  desktop: { refreshRates: [120, 60], frameMs: { 120: 8.33, 60: 16.6 } },
  mobile: { refreshRates: [60], frameMs: { 60: 16.6 }, memoryMb3d: 350, memoryMb2d: 180 },
  web: { refreshRates: [60, 30], frameMs: { 60: 16.6, 30: 33.3 }, firstFrameSeconds: 2 },
};

/** Order in which quality is given up when a sample keeps missing budget (§4.2). */
export const DEGRADE_LADDER = [
  'shadows_off',
  'resolution_0.85',
  'resolution_0.7',
  'particles_off',
  'refresh_down',
];

/** Static per-scene budget checked before a pack runs (§4.3). */
export const SCENE_BUDGETS = {
  maxTriangles: 250000,
  maxMaterials: 48,
  maxDrawCalls: 180,
  maxParticles: 256,
  maxLights: 4,
  maxPostFx: 2,
};

/** Built-in primitive triangle counts (mirrors constants.gd). */
export const PRIMITIVE_TRIANGLES = {
  quad: 2,
  plane: 2,
  box: 12,
  cube: 12,
  sphere: 960,
  capsule: 480,
  cylinder: 240,
};

/** Highest supported rate <= preferred; otherwise the 72Hz floor. */
export function chooseRefreshRate(supported, preferred = 120) {
  let best = 0;
  for (const rate of REFRESH_RATES) {
    if (supported.includes(rate) && rate <= preferred && rate > best) best = rate;
  }
  return best > 0 ? best : DEFAULT_REFRESH_RATE;
}

export function budgetFor(rate) {
  return PERF_BUDGETS[rate] ?? PERF_BUDGETS[DEFAULT_REFRESH_RATE];
}

export function nextLowerRate(rate) {
  const index = REFRESH_RATES.indexOf(rate);
  return index <= 0 ? 0 : REFRESH_RATES[index - 1];
}

function num(value, fallback = 0) {
  return typeof value === 'number' ? value : fallback;
}

/** Evaluate `{frame_ms, cpu_ms?, render_ms?, gpu_ms?, dropped_ratio?}` at `rate`. */
export function evaluatePerfSample(sample, rate) {
  const budget = budgetFor(rate);
  const issues = [];
  const frameMs = num(sample.frame_ms, 0);
  if (frameMs > budget.frameMs) issues.push(`frame ${frameMs.toFixed(2)}ms > ${budget.frameMs}ms`);
  if (sample.cpu_ms !== undefined && num(sample.cpu_ms) > budget.cpuMs) {
    issues.push(`cpu ${num(sample.cpu_ms).toFixed(2)}ms > ${budget.cpuMs}ms`);
  }
  if (sample.render_ms !== undefined && num(sample.render_ms) > budget.renderMs) {
    issues.push(`render ${num(sample.render_ms).toFixed(2)}ms > ${budget.renderMs}ms`);
  }
  if (sample.gpu_ms !== undefined && num(sample.gpu_ms) > budget.gpuMs) {
    issues.push(`gpu ${num(sample.gpu_ms).toFixed(2)}ms > ${budget.gpuMs}ms`);
  }
  if (sample.dropped_ratio !== undefined && num(sample.dropped_ratio) > budget.maxDroppedRatio) {
    issues.push(`dropped ${num(sample.dropped_ratio).toFixed(3)} > ${budget.maxDroppedRatio}`);
  }
  const within = issues.length === 0;
  return { within, issues, downgrade_to: within ? 0 : nextLowerRate(rate) };
}

export function nextDegrade(current) {
  if (!current) return DEGRADE_LADDER[0];
  const index = DEGRADE_LADDER.indexOf(current);
  if (index < 0 || index + 1 >= DEGRADE_LADDER.length) return '';
  return DEGRADE_LADDER[index + 1];
}

export function qualityFromSteps(steps) {
  if (steps.includes('resolution_0.7') || steps.includes('particles_off')) return 'low';
  if (steps.includes('shadows_off') || steps.includes('resolution_0.85')) return 'medium';
  return 'high';
}

/** Mutates nothing: returns the next perf state for a verdict. */
export function applyVerdict(state, verdict) {
  const next = { ...state, steps: [...(state.steps ?? [])] };
  let rate = state.refresh_rate ?? DEFAULT_REFRESH_RATE;
  next.heat_warning = false;
  if (verdict.within) return next;
  if (rate > DEFAULT_REFRESH_RATE && verdict.downgrade_to > 0) {
    if (verdict.downgrade_to < rate) {
      next.refresh_rate = verdict.downgrade_to;
      if (!next.steps.includes('refresh_down')) next.steps.push('refresh_down');
    }
  } else {
    // At the 72Hz floor: apply the next quality step not yet applied. Only once
    // the whole ladder is spent does another miss raise the heat warning.
    let applied = false;
    for (const step of DEGRADE_LADDER) {
      if (step === 'refresh_down') continue;
      if (!next.steps.includes(step)) {
        next.steps.push(step);
        applied = true;
        break;
      }
    }
    if (!applied) next.heat_warning = true;
  }
  next.quality = qualityFromSteps(next.steps);
  return next;
}

/** Static scene-budget check; returns `string[]` issues (empty = within budget). */
export function checkSceneBudget(scene) {
  const issues = [];
  if (!scene || typeof scene !== 'object' || !Array.isArray(scene.entities)) {
    return ['scene.entities must be an array'];
  }
  let triangles = 0;
  let meshes = 0;
  let lights = 0;
  let particles = 0;
  const colors = new Set();
  for (const entity of scene.entities) {
    if (!entity || typeof entity !== 'object') continue;
    if (entity.mesh !== undefined) {
      meshes += 1;
      if (typeof entity.triangles === 'number') triangles += entity.triangles;
      else if (entity.mesh in PRIMITIVE_TRIANGLES) triangles += PRIMITIVE_TRIANGLES[entity.mesh];
    }
    if (entity.light !== undefined) lights += 1;
    if (entity.particles !== undefined) particles += Number(entity.particles) || 0;
    if (entity.color !== undefined) colors.add(String(entity.color));
  }
  if (triangles > SCENE_BUDGETS.maxTriangles) {
    issues.push(`triangles ${triangles} > ${SCENE_BUDGETS.maxTriangles}`);
  }
  if (meshes > SCENE_BUDGETS.maxDrawCalls) {
    issues.push(`draw calls ${meshes} > ${SCENE_BUDGETS.maxDrawCalls}`);
  }
  if (colors.size > SCENE_BUDGETS.maxMaterials) {
    issues.push(`materials ${colors.size} > ${SCENE_BUDGETS.maxMaterials}`);
  }
  if (lights > SCENE_BUDGETS.maxLights)
    issues.push(`lights ${lights} > ${SCENE_BUDGETS.maxLights}`);
  if (particles > SCENE_BUDGETS.maxParticles) {
    issues.push(`particles ${particles} > ${SCENE_BUDGETS.maxParticles}`);
  }
  if (Array.isArray(scene.post_fx) && scene.post_fx.length > SCENE_BUDGETS.maxPostFx) {
    issues.push(`post-fx ${scene.post_fx.length} > ${SCENE_BUDGETS.maxPostFx}`);
  }
  return issues;
}
