#!/usr/bin/env node
/**
 * T826 — the QR symbol, verified by a real decoder.
 *
 *   node apps/mobile/scripts/pairing-qr.test.mjs
 *
 * A structural assertion ("a finder pattern sits at the corner") proves almost
 * nothing: a matrix with one transposed block looks perfect and scans as
 * garbage. So this test does the whole hand-off:
 *
 *   payload → `buildPairLink` → `qrSymbol` → pixels → **jsQR** → text →
 *   `parsePairLink` → the same three fields.
 *
 * `jsqr` is a devDependency (decode only, ~30 KB, pure JS): the decoder is
 * independent of the `qrcode` encoder under test — the same library encoding and
 * decoding itself would only prove it is self-consistent. It also keeps this
 * test running on every platform in CI, unlike a native scanner. (OpenCV was
 * tried first and is not usable here: this build's `QRCodeDetector` returns an
 * empty string even for its own `QRCodeEncoder` output at version 5.)
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import jsQR from 'jsqr';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

// Under `node_modules` on purpose, for two reasons: node must resolve `qrcode`
// by walking up to the workspace's hoisted `node_modules` (a `/tmp` outDir
// cannot), and the directory is git-ignored — a crashed run must not leave an
// untracked build tree in the repo.
//
// The parent has to be created first: `node_modules/.cache` is not tracked and
// `pnpm install` does not create it — only a previous `expo start`/`export`
// does. On a clean install (CI runs `pnpm install` + `pnpm -r test` and never
// exports) `mkdtempSync` would fail with ENOENT.
const cacheDir = path.join(repoRoot, 'node_modules', '.cache');
mkdirSync(cacheDir, { recursive: true });
const outDir = mkdtempSync(path.join(cacheDir, 'pairing-qr-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/qr.ts'),
    path.join(appRoot, 'src/pairings/link.ts'),
    path.join(appRoot, 'src/pairings/qrcode-core.d.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src/pairings'),
    '--module',
    'commonjs',
    '--target',
    'es2022',
    '--moduleResolution',
    'node10',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const qr = await import(pathToFileURL(path.join(outDir, 'qr.js')).href);
const link = await import(pathToFileURL(path.join(outDir, 'link.js')).href);

const PAYLOAD = link.buildPairLink({
  relayUrl: 'wss://relay.nini.app',
  code: 'AB12CDE34F',
  machineId: 'machine_7f3a91c2',
});

/**
 * Rasterise a symbol to RGBA: `scale` px per module, 4-module quiet zone
 * (ISO/IEC 18004 §6.3.5), black modules opaque-on-white.
 */
function raster(symbol, scale = 8, quiet = 4) {
  const grid = qr.qrBits(symbol);
  const side = (symbol.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y += 1) {
    const gy = Math.floor(y / scale) - quiet;
    for (let x = 0; x < side; x += 1) {
      const gx = Math.floor(x / scale) - quiet;
      const dark = gy >= 0 && gx >= 0 && gy < symbol.size && gx < symbol.size && grid[gy][gx] === 1;
      if (!dark) continue;
      const at = (y * side + x) * 4;
      data[at] = 0;
      data[at + 1] = 0;
      data[at + 2] = 0;
    }
  }
  return { data, side };
}

/** Decode with jsQR. Returns `''` when nothing is readable. */
function decodePixels(symbol, scale = 8) {
  const { data, side } = raster(symbol, scale);
  return jsQR(data, side, side)?.data ?? '';
}

// ------------------------------------------------------------------ structure
test('the symbol is a legal QR version with three finder patterns', () => {
  const symbol = qr.qrSymbol(PAYLOAD);
  assert.ok(symbol.version >= 1 && symbol.version <= 40, `version ${symbol.version}`);
  assert.equal(symbol.size, 17 + symbol.version * 4);
  assert.equal(symbol.rows.length, symbol.size);

  const grid = qr.qrBits(symbol);
  const finderAt = (y, x) => {
    // 7×7 finder: dark border, light ring, dark 3×3 core.
    for (let dy = 0; dy < 7; dy += 1) {
      for (let dx = 0; dx < 7; dx += 1) {
        const border = dy === 0 || dy === 6 || dx === 0 || dx === 6;
        const core = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
        assert.equal(grid[y + dy][x + dx], border || core ? 1 : 0, `finder ${y},${x} @ ${dy},${dx}`);
      }
    }
  };
  finderAt(0, 0);
  finderAt(0, symbol.size - 7);
  finderAt(symbol.size - 7, 0);
});

test('runs and bits describe the same picture', () => {
  const symbol = qr.qrSymbol(PAYLOAD);
  const grid = qr.qrBits(symbol);
  symbol.rows.forEach((runs, y) => {
    const painted = new Array(symbol.size).fill(0);
    for (const run of runs) for (let x = run.x; x < run.x + run.width; x += 1) painted[x] = 1;
    assert.deepEqual(painted, grid[y], `row ${y}`);
    // A run list never holds two adjacent runs (that would just be one).
    for (let i = 1; i < runs.length; i += 1) {
      assert.ok(runs[i].x > runs[i - 1].x + runs[i - 1].width - 1, `row ${y} run ${i}`);
    }
  });
});

test('an empty payload is a programming error, not a blank code', () => {
  assert.throws(() => qr.qrSymbol('   '), /empty payload/);
});

// ------------------------------------------------------------------- decoding
test('jsQR reads the payload back, field for field', () => {
  const decoded = decodePixels(qr.qrSymbol(PAYLOAD));
  assert.equal(decoded, PAYLOAD);

  const parsed = link.parsePairLink(decoded);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.payload, {
    relayUrl: 'wss://relay.nini.app',
    code: 'AB12CDE34F',
    machineId: 'machine_7f3a91c2',
  });
});

test('a longer relay path also decodes (the version grows, the encoding does not change)', () => {
  const longPayload = link.buildPairLink({
    relayUrl: 'https://relay-team-01.example.internal:8443/nini',
    code: 'ZZZZZ11111',
    machineId: 'machine_a1b2c3d4e5f6a7b8',
  });
  const symbol = qr.qrSymbol(longPayload);
  assert.ok(symbol.version >= 5, `expected a bigger version, got ${symbol.version}`);
  assert.equal(decodePixels(symbol), longPayload);
});

test('the legacy 6-digit code decodes too', () => {
  const legacy = link.buildPairLink({
    relayUrl: 'wss://relay.nini.app',
    code: '418302',
    machineId: 'machine_7f3a91c2',
  });
  assert.equal(decodePixels(qr.qrSymbol(legacy)), legacy);
});

test('the symbol survives the size the card actually paints (3 px/module)', () => {
  assert.equal(decodePixels(qr.qrSymbol(PAYLOAD), 3), PAYLOAD);
});
