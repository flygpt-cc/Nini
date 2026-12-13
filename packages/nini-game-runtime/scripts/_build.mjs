import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const packageDir = path.resolve(here, '..');
export const repoRoot = path.resolve(packageDir, '..', '..');
const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/**
 * Compile the real `src/*.ts` into a temp dir (CommonJS) so `node:test` can
 * `require` it. Types are checked separately by `tsc --noEmit -p tsconfig.json`
 * (first step of `pnpm test`), same split as `packages/nini-client-data`.
 */
export function buildPackage() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-game-runtime-'));
  execFileSync(
    tsc,
    [
      path.join(packageDir, 'src/index.ts'),
      // The built-in packs are a second entry point (they are data, not part of
      // the engine's public surface), so behaviour tests can load them too.
      path.join(packageDir, 'src/packs/index.ts'),
      '--outDir',
      outDir,
      '--rootDir',
      path.join(packageDir, 'src'),
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--lib',
      'es2022',
      '--skipLibCheck',
      '--noCheck',
      '--ignoreConfig',
      '--ignoreDeprecations',
      '6.0',
    ],
    { stdio: 'inherit' },
  );
  return outDir;
}

export function loadPackage(outDir) {
  const require = createRequire(path.join(packageDir, 'package.json'));
  return require(path.join(outDir, 'index.js'));
}

export function loadPacks(outDir) {
  const require = createRequire(path.join(packageDir, 'package.json'));
  return require(path.join(outDir, 'packs/index.js'));
}
