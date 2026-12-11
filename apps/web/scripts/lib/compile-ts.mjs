#!/usr/bin/env node
/**
 * Shared helper for the node-only unit tests: emit a few TypeScript entries to
 * a temp dir so the tests can import them with node's ESM loader.
 *
 * The console's sources use extensionless relative imports (Vite/tsc resolve
 * them, node does not), so `tsc` does the rewriting. Type checking is *not*
 * done here — `pnpm -C apps/web build` owns that.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const webDir = path.resolve(here, '../..');
export const repoRoot = path.resolve(webDir, '../..');

/**
 * @param {string[]} entries absolute paths of the entry .ts files
 * @param {string} prefix temp-dir prefix
 * @returns {Promise<{ outDir: string; load: (rel: string) => Promise<any>; cleanup: () => void }>}
 */
export async function compileForNode(entries, prefix = 'nini-web-test-') {
  const outDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  // `store/events.ts` imports the part-identity rule from the client-data
  // package by relative path, so the emit root must be the repo for in-repo
  // entries. Temp-file entries (a `// @pure:` slice with no repo imports) keep
  // tsc's inferred root (`load` below tries every layout).
  const insideRepo = entries.every((entry) => !path.relative(repoRoot, entry).startsWith('..'));
  const rootDirArgs = insideRepo ? ['--rootDir', repoRoot] : [];
  execFileSync(
    path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
    [
      ...entries,
      '--outDir',
      outDir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--skipLibCheck',
      '--noCheck',
      '--ignoreDeprecations',
      '6.0',
      '--ignoreConfig',
      ...rootDirArgs,
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  return {
    outDir,
    /**
     * Resolve an emitted module. With `--rootDir repoRoot` a web source file
     * maps to `outDir/apps/web/src/<rel>`; older call sites still pass the
     * pre-change shapes (nested by `src`, or flat), so try all of them.
     */
    load: (rel) => {
      const candidates = [
        path.join(outDir, rel),
        path.join(outDir, 'apps/web/src', rel),
        // A bare file name is usually `src/lib/<name>.ts` (older call sites
        // compiled a single `lib` entry and got a flat emit).
        path.join(outDir, 'apps/web/src/lib', rel),
        path.join(outDir, path.basename(rel)),
      ];
      const found = candidates.find((candidate) => existsSync(candidate));
      if (!found) {
        throw new Error(`emitted module not found for ${rel}: ${candidates.join(', ')}`);
      }
      return import(pathToFileURL(found).href);
    },
    cleanup: () => rmSync(outDir, { recursive: true, force: true }),
  };
}
