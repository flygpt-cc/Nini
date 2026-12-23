#!/usr/bin/env node
/**
 * T1339 — headless smoke run for the NGE v3 Godot runtime.
 *
 *   node apps/nini-game-runtime/scripts/smoke-headless.mjs
 *
 * Requires Godot 4 (GODOT_BIN or `godot` on PATH). Runs four steps and exits
 * non-zero if any of them fails:
 *   1. `godot --headless --import` (project parses, scripts compile, no errors)
 *   2. `scripts/smoke_test.gd` (pack/config/scene/behaviors/save/replay/perf/bridge)
 *   2b. `scripts/action_game_test.gd` (T1343/T1377 landscape side-scroller action pack: deterministic
 *      gameplay, story beats, boss phases, restart/pause, hard techno audio)
 *   3. HostBridge stdio round-trips against the main scene for both
 *      `com.nini.demo.blocks` and `com.nini.game.zhaoyun-rescue`: host.hello ->
 *      runtime.hello, host.ping -> runtime.pong, game.state frames (the action
 *      pack also exposes phase/hp/progress/kills/player), host.pause/resume and
 *      host.stop -> game.exit + clean process exit.
 *
 * The Node unit tests (`npm test`) stay Godot-free for CI; this script is the
 * "Godot is installed" verification.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');

function findGodot() {
  const candidates = [
    process.env.GODOT_BIN,
    '/Applications/Godot.app/Contents/MacOS/Godot',
    'godot',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate !== 'godot' && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 20_000 });
    if (probe.status === 0) return candidate;
  }
  return null;
}

function fail(message) {
  console.error(`SMOKE-HEADLESS FAIL: ${message}`);
  process.exit(1);
}

const godot = findGodot();
if (!godot) fail('Godot 4 not found (set GODOT_BIN or install godot)');
console.log(`godot: ${godot}`);
const version = spawnSync(godot, ['--version'], {
  encoding: 'utf8',
  timeout: 20_000,
}).stdout.trim();
console.log(`godot version: ${version}`);

// 1. import -----------------------------------------------------------------
{
  const result = spawnSync(godot, ['--headless', '--path', runtimeRoot, '--import'], {
    encoding: 'utf8',
    timeout: 180_000,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const scriptErrors = output
    .split('\n')
    .filter((line) => /SCRIPT ERROR|Parse Error|Compile Error/.test(line));
  if (result.status !== 0 || scriptErrors.length > 0) {
    console.error(output);
    fail(`godot --import failed (status ${result.status}): ${scriptErrors.join('; ')}`);
  }
  console.log('import: ok');
}

// 2. smoke_test.gd ----------------------------------------------------------
{
  const result = spawnSync(
    godot,
    ['--headless', '--path', runtimeRoot, '-s', 'res://scripts/smoke_test.gd'],
    { encoding: 'utf8', timeout: 120_000 },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const summary = /SMOKE SUMMARY passed=(\d+) failed=(\d+)/.exec(output);
  if (result.status !== 0 || !summary || summary[2] !== '0') {
    console.error(output);
    fail(`smoke_test.gd failed (status ${result.status})`);
  }
  console.log(`smoke_test.gd: ok (passed=${summary[1]} failed=${summary[2]})`);
}

// 2b. action_game_test.gd ---------------------------------------------------
{
  const result = spawnSync(
    godot,
    ['--headless', '--path', runtimeRoot, '-s', 'res://scripts/action_game_test.gd'],
    { encoding: 'utf8', timeout: 180_000 },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const summary = /ACTION SUMMARY passed=(\d+) failed=(\d+)/.exec(output);
  if (result.status !== 0 || !summary || summary[2] !== '0') {
    console.error(output);
    fail(`action_game_test.gd failed (status ${result.status})`);
  }
  console.log(`action_game_test.gd: ok (passed=${summary[1]} failed=${summary[2]})`);
}

// 2c. tank_game_test.gd -----------------------------------------------------
{
  const result = spawnSync(
    godot,
    ['--headless', '--path', runtimeRoot, '-s', 'res://scripts/tank_game_test.gd'],
    { encoding: 'utf8', timeout: 300_000 },
  );
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const summary = /TANK SUMMARY passed=(\d+) failed=(\d+)/.exec(output);
  if (result.status !== 0 || !summary || summary[2] !== '0') {
    console.error(output);
    fail(`tank_game_test.gd failed (status ${result.status})`);
  }
  console.log(`tank_game_test.gd: ok (passed=${summary[1]} failed=${summary[2]})`);
}

// 3. HostBridge stdio round-trip -------------------------------------------
function runStdioRoundTrip({ pack, checkActionState = false, checkTankState = false }) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless',
      '--path',
      runtimeRoot,
      '--',
      '--pack',
      pack,
      '--mode',
      'play',
      '--bridge',
      'stdio',
    ];
    const child = spawn(godot, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const seen = [];
    let stderr = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(seen);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('stdio round-trip timed out'));
    }, 30_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    let phase = 'waiting';
    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    const maybeAdvance = () => {
      const pong = seen.some((msg) => msg.t === 'runtime.pong' && msg.ts === 1234);
      const states = seen.filter((msg) => msg.t === 'game.state').length;
      if (phase === 'waiting' && pong && states >= 2) {
        if (checkActionState || checkTankState) {
          phase = 'pause';
          send({ t: 'host.pause' });
        } else {
          phase = 'stop';
          send({ t: 'host.stop' });
        }
      } else if (
        phase === 'pause' &&
        seen.some((msg) => msg.t === 'game.event' && msg.name === 'paused')
      ) {
        phase = 'resume';
        send({ t: 'host.resume' });
      } else if (
        phase === 'resume' &&
        seen.some((msg) => msg.t === 'game.event' && msg.name === 'resumed')
      ) {
        phase = 'stop';
        send({ t: 'host.stop' });
      }
    };
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      seen.push(msg);
      maybeAdvance();
    });
    child.on('error', (error) => finish(error));
    child.on('exit', (code, signal) => {
      const types = seen.map((msg) => msg.t);
      const hasHello = seen.some(
        (msg) =>
          msg.t === 'runtime.hello' &&
          msg.protocol === 'nini.hostbridge/1' &&
          msg.runtime === 'godot' &&
          msg.engineVersion === '1.0.0' &&
          msg.capabilities === 63,
      );
      const hasStarted = seen.some((msg) => msg.t === 'game.event' && msg.name === 'started');
      const hasPong = seen.some((msg) => msg.t === 'runtime.pong' && msg.ts === 1234);
      const stateMsgs = seen.filter((msg) => msg.t === 'game.state');
      const states = stateMsgs.length;
      const hasExit = seen.some((msg) => msg.t === 'game.exit' && msg.reason === 'host_stop');
      let actionStateOk = true;
      let actionDetail = '';
      let tankStateOk = true;
      let tankDetail = '';
      if (checkTankState) {
        const last = stateMsgs.length ? stateMsgs[stateMsgs.length - 1].state || {} : {};
        const hasFields =
          typeof last.phase === 'string' &&
          last.phase === 'garage' &&
          typeof last.result === 'string' &&
          typeof last.score === 'number' &&
          Array.isArray(last.scoreByTeam) &&
          last.scoreByTeam.length === 2 &&
          typeof last.time === 'number' &&
          typeof last.timeLimit === 'number' &&
          typeof last.scoreLimit === 'number' &&
          last.scoreLimit === 30 &&
          Array.isArray(last.units) &&
          Array.isArray(last.player) &&
          last.player.length === 3 &&
          typeof last.hp === 'number' &&
          typeof last.maxHp === 'number' &&
          typeof last.ammo === 'number' &&
          typeof last.ammoMax === 'number' &&
          typeof last.mineCooldown === 'number' &&
          typeof last.chassis === 'string' &&
          typeof last.gun === 'string' &&
          typeof last.config === 'object' &&
          last.config !== null &&
          typeof last.config.difficulty === 'string' &&
          typeof last.audioUnlocked === 'boolean' &&
          typeof last.orientation === 'string' &&
          last.orientation === 'landscape';
        const hasPaused = seen.some((msg) => msg.t === 'game.event' && msg.name === 'paused');
        const hasResumed = seen.some((msg) => msg.t === 'game.event' && msg.name === 'resumed');
        tankStateOk = hasFields && hasPaused && hasResumed;
        tankDetail = ` phases=${[hasFields, hasPaused, hasResumed].join('/')} last=${JSON.stringify({
          phase: last.phase,
          result: last.result,
          score: last.score,
          scoreByTeam: last.scoreByTeam,
          time: last.time,
          units: Array.isArray(last.units) ? last.units.length : last.units,
          player: last.player,
          hp: last.hp,
          ammo: last.ammo,
          chassis: last.chassis,
          gun: last.gun,
          config: last.config,
          orientation: last.orientation,
        })}`;
      }
      if (checkActionState) {
        const last = stateMsgs.length ? stateMsgs[stateMsgs.length - 1].state || {} : {};
        const hasFields =
          typeof last.phase === 'string' &&
          last.phase === 'playing' &&
          typeof last.hp === 'number' &&
          typeof last.maxHp === 'number' &&
          typeof last.progress === 'number' &&
          typeof last.kills === 'number' &&
          Array.isArray(last.player) &&
          last.player.length === 3 &&
          typeof last.hasBaby === 'boolean' &&
          typeof last.bossHp === 'number' &&
          typeof last.result === 'string' &&
          typeof last.audioUnlocked === 'boolean' &&
          typeof last.fontLoaded === 'boolean' &&
          typeof last.orientation === 'string' &&
          last.orientation === 'landscape';
        const hasPaused = seen.some((msg) => msg.t === 'game.event' && msg.name === 'paused');
        const hasResumed = seen.some((msg) => msg.t === 'game.event' && msg.name === 'resumed');
        actionStateOk = hasFields && hasPaused && hasResumed;
        actionDetail = ` phases=${[hasFields, hasPaused, hasResumed].join('/')} last=${JSON.stringify({
          phase: last.phase,
          hp: last.hp,
          progress: last.progress,
          kills: last.kills,
          player: last.player,
          hasBaby: last.hasBaby,
          bossHp: last.bossHp,
          orientation: last.orientation,
          fontLoaded: last.fontLoaded,
          audioUnlocked: last.audioUnlocked,
        })}`;
      }
      if (
        code === 0 &&
        hasHello &&
        hasStarted &&
        hasPong &&
        states >= 2 &&
        hasExit &&
        actionStateOk &&
        tankStateOk
      ) {
        console.log(
          `stdio round-trip ${pack}: ok (${types.length} frames: ${[...new Set(types)].join(', ')})${actionDetail}${tankDetail}`,
        );
        finish();
      } else {
        finish(
          new Error(
            `stdio round-trip failed for ${pack}: exit=${code} signal=${signal} hello=${hasHello} ` +
              `started=${hasStarted} pong=${hasPong} states=${states} exit=${hasExit} ` +
              `actionState=${actionStateOk}${actionDetail} tankState=${tankStateOk}${tankDetail} types=${types.join(',')} stderr=${stderr.slice(0, 400)}`,
          ),
        );
      }
    });
    send({
      t: 'host.hello',
      protocol: 'nini.hostbridge/1',
      host: 'desktop',
      platform: 'desktop',
      capabilities: 63,
    });
    send({ t: 'host.ping', ts: 1234 });
  });
}

try {
  await runStdioRoundTrip({ pack: 'res://builtin_packs/com.nini.demo.blocks' });
  await runStdioRoundTrip({
    pack: 'res://builtin_packs/com.nini.game.zhaoyun-rescue',
    checkActionState: true,
  });
  await runStdioRoundTrip({
    pack: 'res://builtin_packs/com.nini.game.copper-bay',
    checkTankState: true,
  });
} catch (error) {
  fail(error.message);
}

console.log('SMOKE-HEADLESS PASS');
