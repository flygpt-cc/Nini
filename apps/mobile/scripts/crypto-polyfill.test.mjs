#!/usr/bin/env node
/**
 * Mobile CSPRNG guard (contract v1.3 §17).
 *
 *   node apps/mobile/scripts/crypto-polyfill.test.mjs
 *
 * React Native/Hermes has no WebCrypto, so `apps/mobile/index.ts` must install
 * `react-native-get-random-values` before anything can reach the SDK. This test
 * pins three things that are easy to break silently:
 *
 *   1. the polyfill import is the *first* import of the entry point, ahead of
 *      `./App` (which pulls `@nini/sdk-ts`);
 *   2. the package is a real dependency (typo / dropped dep would fail at boot);
 *   3. with a `crypto.getRandomValues` of the shape the polyfill installs, the
 *      SDK handshake works — and without it, the SDK fails loudly instead of
 *      falling back to Math.random().
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const sdkSrc = path.join(repoRoot, 'packages', 'nini-sdk-ts', 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-crypto-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

console.log(`[build] tsc -> ${outDir}`);
execFileSync(
  tscBin,
  [
    '--outDir',
    outDir,
    '--rootDir',
    sdkSrc,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
    '--target',
    'es2022',
    '--lib',
    'es2022,dom',
    '--strict',
    '--skipLibCheck',
    '--esModuleInterop',
    '--noEmit',
    'false',
    ...readdirSync(sdkSrc)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(sdkSrc, name)),
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const { E2ESession } = require(path.join(outDir, 'e2e.js'));
const { relayClientUrl } = require(path.join(outDir, 'relay-transport.js'));

/** Swap `globalThis.crypto` for the duration of `run`, then restore it. */
async function withCrypto(value, run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, writable: true });
  try {
    return await run();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else delete globalThis.crypto;
  }
}

test('the entry point installs the polyfill before anything imports the SDK', () => {
  const entry = readFileSync(path.join(appRoot, 'index.ts'), 'utf8');
  const imports = entry
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('import '));
  assert.equal(
    imports[0],
    "import 'react-native-get-random-values';",
    `first import must be the CSPRNG polyfill, got: ${imports[0]}`,
  );
  const polyfillAt = entry.indexOf("import 'react-native-get-random-values'");
  const appAt = entry.indexOf("from './App'");
  assert.ok(polyfillAt >= 0 && appAt > polyfillAt, 'polyfill must precede ./App');
  assert.equal(
    entry.includes('@nini/sdk-ts'),
    false,
    'the entry itself must not import the SDK before the polyfill',
  );
});

test('react-native-get-random-values is a declared dependency', () => {
  const pkg = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  assert.equal(typeof pkg.dependencies['react-native-get-random-values'], 'string');
});

test('with a polyfilled crypto.getRandomValues the E2E handshake starts', async () => {
  const polyfilled = {
    getRandomValues(array) {
      randomFillSync(array);
      return array;
    },
  };
  await withCrypto(polyfilled, () => {
    assert.equal(typeof globalThis.crypto.getRandomValues, 'function');
    const session = new E2ESession('ABCDE-FGHJK');
    const init = session.init({
      t: 'e2e.hello',
      v: 1,
      pk: Buffer.alloc(32, 7).toString('base64'),
      salt: Buffer.alloc(16, 9).toString('base64'),
    });
    assert.equal(Buffer.from(String(init.pk), 'base64').length, 32);
    const first = new Uint8Array(16);
    const second = new Uint8Array(16);
    globalThis.crypto.getRandomValues(first);
    globalThis.crypto.getRandomValues(second);
    assert.notDeepEqual([...first], [...second], 'two draws must not be identical');
  });
});

test('without crypto.getRandomValues the SDK fails loudly (no Math.random fallback)', async () => {
  await withCrypto(undefined, () => {
    assert.throws(
      () => new E2ESession('ABCDE-FGHJK'),
      (error) => {
        assert.equal(error.code, 'e2e_failed');
        assert.match(error.message, /getRandomValues/);
        return true;
      },
    );
  });
});

test('the relay URL hashes the canonical code (no plaintext code on the wire)', () => {
  const url = new URL(relayClientUrl('wss://relay.example', 'abcde-fghjk'));
  assert.equal(
    url.searchParams.get('h'),
    Buffer.from(
      require('node:crypto').createHash('sha256').update('ABCDEFGHJK', 'utf8').digest(),
    ).toString('base64url'),
  );
  assert.equal(url.toString().includes('ABCDE'), false);
});
