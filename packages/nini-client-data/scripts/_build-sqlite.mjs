/**
 * Build `src/index.ts` **and** `src/entries/sqlite-node.ts` into one temp dir.
 *
 * `_build.mjs` compiles only `src/index.ts`, which is the right thing for every
 * existing suite (the barrel is the public surface). The SQLite adapter lives
 * on its own entry — `src/index.ts` is deliberately untouched by that slice —
 * so a test that needs both has to pass two root files. Nothing here is shared
 * state: each call gets a fresh temp directory.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { packageDir, repoRoot } from './_build.mjs';

const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

export function buildPackageWithSqlite() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-client-data-sqlite-'));
  execFileSync(
    tsc,
    [
      path.join(packageDir, 'src/index.ts'),
      path.join(packageDir, 'src/entries/sqlite-node.ts'),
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

/** `{ ...core barrel, ...sqlite entry }` — one namespace for the tests. */
export async function loadSqlitePackage(outDir) {
  const core = await import(pathToFileURL(path.join(outDir, 'index.js')).href);
  const sqlite = await import(pathToFileURL(path.join(outDir, 'entries/sqlite-node.js')).href);
  return { ...core, ...sqlite };
}
