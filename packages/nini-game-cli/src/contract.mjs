/**
 * Loads `@nini/game-contract` for the CLI.
 *
 * The contract package is TypeScript published as ESM; Node cannot execute the
 * bare `.ts` sources on every supported runtime (>=20), so the CLI compiles the
 * contract sources to CommonJS in an OS-temp cache directory keyed by the
 * source digest. Tests may point `NINI_GAME_CONTRACT` at a prebuilt CJS entry.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(here, '..');
const repoRoot = path.resolve(cliDir, '..', '..');
const contractDir = path.resolve(repoRoot, 'packages', 'nini-game-contract');
const contractSrc = path.join(contractDir, 'src');

let cached = null;

export function loadContract() {
  if (cached) return cached;
  if (process.env.NINI_GAME_CONTRACT) {
    const require = createRequire(import.meta.url);
    cached = require(path.resolve(process.env.NINI_GAME_CONTRACT));
    return cached;
  }
  if (!existsSync(contractSrc)) {
    throw new Error(`nini-game-contract sources not found at ${contractSrc}`);
  }
  const files = readdirSync(contractSrc)
    .filter((name) => name.endsWith('.ts'))
    .sort();
  const digest = createHash('sha256');
  for (const name of files) {
    digest.update(name);
    digest.update('\0');
    digest.update(readFileSync(path.join(contractSrc, name)));
    digest.update('\0');
  }
  const tag = digest.digest('hex').slice(0, 16);
  const outDir = path.join(os.tmpdir(), `nini-game-contract-cjs-${tag}`);
  const entry = path.join(outDir, 'index.js');
  if (!existsSync(entry)) {
    mkdirSync(outDir, { recursive: true });
    const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
    execFileSync(
      tsc,
      [
        path.join(contractSrc, 'index.ts'),
        '--outDir',
        outDir,
        '--rootDir',
        contractSrc,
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
      { stdio: 'pipe' },
    );
  }
  const require = createRequire(import.meta.url);
  cached = require(entry);
  return cached;
}
