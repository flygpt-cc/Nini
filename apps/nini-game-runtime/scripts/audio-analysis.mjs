#!/usr/bin/env node
/**
 * T1343 — measure the rendered hard-techno BGM + SFX WAVs (no external deps).
 *
 *   node apps/nini-game-runtime/scripts/audio-analysis.mjs [--dir build/audio]
 *
 * Reads the files written by `scripts/render_audio.gd` and checks:
 *   * every WAV is 16-bit mono PCM at 44.1 kHz and not silent;
 *   * peak stays below full scale and nothing is clipped;
 *   * BGM RMS is in the loud hard-techno range;
 *   * BGM tempo estimated from the onset-envelope autocorrelation is ≈ 158 BPM
 *     (152–162 allowed) and matches the loop duration (4 bars / 16 beats);
 *   * the loop seam jump is no larger than the largest normal adjacent-sample
 *     step (a seamless loop has no discontinuity at the wrap point);
 *   * all 14 SFX exist, are audible and unclipped.
 * Writes `build/audio/analysis.json` and exits non-zero on any failure.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');
const args = process.argv.slice(2);
const dirArg = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : null;
const audioDir = dirArg ? path.resolve(dirArg) : path.join(runtimeRoot, 'build', 'audio');
const SFX_NAMES = [
  'attack', 'hit', 'kill', 'hurt', 'dodge', 'pickup', 'baby_rescue',
  'sword_pickup', 'boss_spawn', 'boss_phase', 'zhangfei', 'victory',
  'defeat', 'ui',
];

function parseWav(file) {
  const buf = readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`${file}: not a RIFF/WAVE file`);
  }
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = buf.subarray(offset + 8, offset + 8 + size);
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bits: body.readUInt16LE(14),
      };
    } else if (id === 'data') {
      data = body;
    }
    offset += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`${file}: missing fmt/data chunk`);
  const frames = Math.floor(data.length / 2);
  const samples = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) samples[i] = data.readInt16LE(i * 2) / 32768;
  return { fmt, samples, frames };
}

function basicStats(wav) {
  const { samples, frames } = wav;
  let peak = 0;
  let sumSq = 0;
  let clipped = 0;
  let maxAdj = 0;
  let prev = samples[0] ?? 0;
  for (let i = 0; i < frames; i += 1) {
    const v = samples[i];
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sumSq += v * v;
    if (v >= 32767 / 32768 || v <= -1) clipped += 1;
    if (i > 0) {
      const d = Math.abs(v - prev);
      if (d > maxAdj) maxAdj = d;
    }
    prev = v;
  }
  const seam = frames > 1 ? Math.abs(samples[0] - samples[frames - 1]) : 0;
  return {
    frames,
    durationSeconds: frames / wav.fmt.sampleRate,
    peak,
    rms: Math.sqrt(sumSq / Math.max(1, frames)),
    clipped,
    maxAdjacentDelta: maxAdj,
    loopSeamDelta: seam,
    loopSeamRatio: seam / Math.max(1e-9, maxAdj),
  };
}

/** Onset-envelope autocorrelation → BPM, searched over 120–200 BPM. */
function estimateBpm(samples, sampleRate) {
  const hop = 64;
  const win = 256;
  const frames = Math.floor((samples.length - win) / hop);
  const energy = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let e = 0;
    const start = f * hop;
    for (let i = 0; i < win; i += 1) e += samples[start + i] * samples[start + i];
    energy[f] = Math.sqrt(e / win);
  }
  const onset = new Float64Array(frames);
  for (let f = 1; f < frames; f += 1) onset[f] = Math.max(0, energy[f] - energy[f - 1]);
  const envRate = sampleRate / hop;
  const mean = onset.reduce((a, b) => a + b, 0) / Math.max(1, frames);
  for (let f = 0; f < frames; f += 1) onset[f] -= mean;
  const sampleAt = (arr, pos) => {
    const i0 = Math.floor(pos);
    if (i0 < 0 || i0 + 1 >= arr.length) return 0;
    const t = pos - i0;
    return arr[i0] * (1 - t) + arr[i0 + 1] * t;
  };
  let best = { bpm: 0, corr: -Infinity, lagSeconds: 0 };
  for (let lagSec = 0.3; lagSec <= 0.5; lagSec += 0.0002) {
    const lag = lagSec * envRate;
    let num = 0;
    let den = 0;
    for (let f = 0; f + Math.ceil(lag) < frames; f += 1) {
      const a = onset[f];
      const b = sampleAt(onset, f + lag);
      num += a * b;
      den += a * a;
    }
    const corr = num / Math.max(1e-9, den);
    if (corr > best.corr) best = { bpm: 60 / lagSec, corr, lagSeconds: lagSec };
  }
  return {
    bpm: best.bpm,
    correlation: best.corr,
    beatSeconds: best.lagSeconds,
    envRate,
  };
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
}

function main() {
  const analyses = { bgm: null, sfx: {}, checks: results };
  const bgmPath = path.join(audioDir, 'bgm-hardtechno-158.wav');
  let bgm;
  try {
    bgm = parseWav(bgmPath);
  } catch (error) {
    check('BGM wav readable', false, error.message);
    return finish();
  }
  check('BGM is 16-bit mono PCM 44.1 kHz', bgm.fmt.format === 1 && bgm.fmt.channels === 1 && bgm.fmt.bits === 16 && bgm.fmt.sampleRate === 44100, JSON.stringify(bgm.fmt));
  const stats = basicStats(bgm);
  const tempo = estimateBpm(bgm.samples, bgm.fmt.sampleRate);
  analyses.bgm = {
    file: bgmPath,
    bytes: readFileSync(bgmPath).length,
    ...stats,
    ...tempo,
    expectedBpm: 158,
    beatsInLoop: stats.durationSeconds / tempo.beatSeconds,
  };
  check('BGM not silent (peak > 0.3, rms > 0.08)', stats.peak > 0.3 && stats.rms > 0.08, `peak=${stats.peak.toFixed(4)} rms=${stats.rms.toFixed(4)}`);
  check('BGM unclipped (peak <= 0.95, clipped = 0)', stats.peak <= 0.95 && stats.clipped === 0, `peak=${stats.peak.toFixed(4)} clipped=${stats.clipped}`);
  check('BGM tempo ≈ 158 BPM (152–162)', tempo.bpm >= 152 && tempo.bpm <= 162, `bpm=${tempo.bpm.toFixed(2)} corr=${tempo.correlation.toFixed(3)} beat=${tempo.beatSeconds.toFixed(4)}s`);
  const loopBeats = stats.durationSeconds / (60 / 158);
  check('BGM loop = 16 beats @158 BPM (4 bars)', Math.abs(loopBeats - 16) < 0.01, `loop=${loopBeats.toFixed(4)} beats (${stats.durationSeconds.toFixed(4)}s)`);
  check('BGM loop seam ≤ max adjacent sample step (seamless wrap)', stats.loopSeamDelta <= stats.maxAdjacentDelta, `seam=${stats.loopSeamDelta.toFixed(4)} maxAdj=${stats.maxAdjacentDelta.toFixed(4)} ratio=${stats.loopSeamRatio.toFixed(3)}`);

  for (const name of SFX_NAMES) {
    const file = path.join(audioDir, `sfx-${name}.wav`);
    try {
      const wav = parseWav(file);
      const st = basicStats(wav);
      analyses.sfx[name] = { file, ...st };
      const ok =
        wav.fmt.format === 1 && wav.fmt.channels === 1 && wav.fmt.bits === 16 &&
        st.peak > 0.05 && st.peak <= 0.95 && st.clipped === 0 && st.rms > 0.03 && st.frames > 1000;
      check(`SFX ${name} audible + unclipped`, ok, `frames=${st.frames} peak=${st.peak.toFixed(3)} rms=${st.rms.toFixed(3)} clipped=${st.clipped}`);
    } catch (error) {
      check(`SFX ${name} readable`, false, error.message);
    }
  }
  return finish();

  function finish() {
    const failed = results.filter((item) => !item.ok).length;
    analyses.summary = { total: results.length, failed };
    try {
      writeFileSync(path.join(audioDir, 'analysis.json'), `${JSON.stringify(analyses, null, 2)}\n`);
    } catch {
      /* best effort */
    }
    console.log(`\naudio analysis: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
    return failed === 0 ? 0 : 1;
  }
}

const code = main();
process.exitCode = code;
