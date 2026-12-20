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
 * (first step of the package `test` script).
 */
export function buildPackage() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-game-contract-'));
  execFileSync(
    tsc,
    [
      path.join(packageDir, 'src/index.ts'),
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

export function loadContract() {
  const outDir = buildPackage();
  const require = createRequire(path.join(packageDir, 'package.json'));
  const pkg = require(path.join(outDir, 'index.js'));
  pkg.__outDir = outDir;
  return pkg;
}
