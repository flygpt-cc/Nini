#!/usr/bin/env node
/**
 * T1339 — headless smoke run for the NGE v3 Godot runtime.
 *
 *   node apps/nini-game-runtime/scripts/smoke-headless.mjs
 *
 * Requires Godot 4 (GODOT_BIN or `godot` on PATH). Runs three steps and exits
 * non-zero if any of them fails:
 *   1. `godot --headless --import` (project parses, scripts compile, no errors)
 *   2. `scripts/smoke_test.gd` (pack/config/scene/behaviors/save/replay/perf/bridge)
 *   3. HostBridge stdio round-trip against the main scene: host.hello ->
 *      runtime.hello, host.ping -> runtime.pong, game.state frames, host.stop
 *      -> game.exit + clean process exit.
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

// 3. HostBridge stdio round-trip -------------------------------------------
function runStdioRoundTrip() {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless',
      '--path',
      runtimeRoot,
      '--',
      '--pack',
      'res://builtin_packs/com.nini.demo.blocks',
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
    }, 25_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    let sentStop = false;
    const maybeStop = () => {
      if (sentStop) return;
      const pong = seen.some((msg) => msg.t === 'runtime.pong' && msg.ts === 1234);
      const states = seen.filter((msg) => msg.t === 'game.state').length;
      if (pong && states >= 2) {
        sentStop = true;
        send({ t: 'host.stop' });
      }
    };
    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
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
      maybeStop();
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
      const states = seen.filter((msg) => msg.t === 'game.state').length;
      const hasExit = seen.some((msg) => msg.t === 'game.exit' && msg.reason === 'host_stop');
      if (code === 0 && hasHello && hasStarted && hasPong && states >= 2 && hasExit) {
        console.log(
          `stdio round-trip: ok (${types.length} frames: ${[...new Set(types)].join(', ')})`,
        );
        finish();
      } else {
        finish(
          new Error(
            `stdio round-trip failed: exit=${code} signal=${signal} hello=${hasHello} ` +
              `started=${hasStarted} pong=${hasPong} states=${states} exit=${hasExit} ` +
              `types=${types.join(',')} stderr=${stderr.slice(0, 400)}`,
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
  await runStdioRoundTrip();
} catch (error) {
  fail(error.message);
}

console.log('SMOKE-HEADLESS PASS');
