import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const packageDir = path.resolve(here, '..');
export const repoRoot = path.resolve(packageDir, '..', '..');
const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/**
 * Compile the real `src/*.ts` into a temp dir (CommonJS, so `require`-style
 * output loads from a bare `.js` file) and return the directory.
 *
 * Types are not checked here — `tsc --noEmit -p tsconfig.json` runs first in
 * `pnpm -C packages/nini-client-data test`. This step only produces runnable
 * JavaScript for `node:test`, the same way `apps/web/scripts/*.test.mjs` and the
 * SDK tests do it.
 */
export function buildPackage() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-client-data-'));
  execFileSync(
    tsc,
    [
      path.join(packageDir, 'src/index.ts'),
      '--outDir',
      outDir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--lib',
      'es2022,dom',
      '--skipLibCheck',
      '--noCheck',
      '--ignoreDeprecations',
      '6.0',
      // TS >= 6 refuses to mix a discovered tsconfig.json with explicit files.
      '--ignoreConfig',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  return outDir;
}

export async function loadPackage(outDir) {
  return import(pathToFileURL(path.join(outDir, 'index.js')).href);
}
