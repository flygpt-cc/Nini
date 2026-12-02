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
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  return {
    outDir,
    /**
     * `tsc` infers `rootDir` from the entries it was given, so the emitted tree
     * may be flat (`errorCopy.js`) or nested (`lib/errorCopy.js`); try both.
     */
    load: (rel) => {
      const nested = path.join(outDir, rel);
      const flat = path.join(outDir, path.basename(rel));
      return import(pathToFileURL(existsSync(nested) ? nested : flat).href);
    },
    cleanup: () => rmSync(outDir, { recursive: true, force: true }),
  };
}
