#!/usr/bin/env node
/**
 * T1343 — render the hard-techno BGM + SFX to WAV and analyse them.
 *
 *   node apps/nini-game-runtime/scripts/render-audio-headless.mjs
 *
 * Runs `godot --headless -s res://scripts/render_audio.gd` (writes 16-bit mono
 * WAVs into build/audio/, gitignored) and then `scripts/audio-analysis.mjs`
 * (peak / RMS / clipping / BPM ≈ 158 / loop seam / all 14 SFX).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');
const candidates = [process.env.GODOT_BIN, '/Applications/Godot.app/Contents/MacOS/Godot', 'godot'].filter(Boolean);
const godot = candidates.find((c) => (c === 'godot' ? spawnSync(c, ['--version']).status === 0 : existsSync(c)));
if (!godot) {
  console.error('RENDER-AUDIO FAIL: Godot 4 not found (set GODOT_BIN)');
  process.exit(1);
}
// Class names (NgeAudioSynth / NgePackFs) come from the .godot import cache, so
// a fresh clone must run --import first (same as smoke-headless.mjs).
const imported = spawnSync(godot, ['--headless', '--path', runtimeRoot, '--import'], {
  encoding: 'utf8',
  timeout: 180_000,
});
const importOut = `${imported.stdout ?? ''}\n${imported.stderr ?? ''}`;
if (/SCRIPT ERROR|Parse Error|Compile Error/.test(importOut)) {
  console.error(importOut);
  console.error('RENDER-AUDIO FAIL: GDScript failed to compile during --import');
  process.exit(1);
}
const render = spawnSync(godot, ['--headless', '--path', runtimeRoot, '-s', 'res://scripts/render_audio.gd'], {
  encoding: 'utf8',
  timeout: 180_000,
});
const renderOut = `${render.stdout ?? ''}\n${render.stderr ?? ''}`;
for (const line of renderOut.split('\n')) {
  if (/^RENDER /.test(line) || /^AUDIO /.test(line)) console.log(line);
}
if (render.status !== 0 || !/RENDER SUMMARY passed=\d+ failed=0/.test(renderOut)) {
  console.error(renderOut);
  console.error(`RENDER-AUDIO FAIL: render_audio.gd exit ${render.status}`);
  process.exit(1);
}
const analysis = spawnSync(process.execPath, [path.join(runtimeRoot, 'scripts', 'audio-analysis.mjs')], {
  encoding: 'utf8',
  timeout: 120_000,
});
process.stdout.write(analysis.stdout ?? '');
if (analysis.stderr) process.stderr.write(analysis.stderr);
if (analysis.status !== 0) {
  console.error(`RENDER-AUDIO FAIL: audio-analysis.mjs exit ${analysis.status}`);
  process.exit(1);
}
console.log('RENDER-AUDIO PASS');
