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
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const webDir = path.resolve(here, '../..');
export const repoRoot = path.resolve(webDir, '../..');

/**
 * The workspace packages the console resolves by **bare specifier**, mapped at
 * their source entry the way `apps/web/tsconfig.json` maps them.
 *
 * A throwaway test project does not inherit that file's `paths`, so a harness
 * that compiles `src/store/useStore.ts` has to repeat the mapping or the import
 * does not resolve at all: the store imports `@nini/sdk-ts` for its wire layer
 * and `@nini/client-data` for the agent-row predicate (§v2.1-1 of
 * `20261212-t694-agent-sessions-local-db-adr.md`). Values are relative to the
 * project's `baseUrl`, which every store harness sets to {@link repoRoot}.
 */
export const WORKSPACE_PATHS = {
  '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'],
  '@nini/client-data': ['packages/nini-client-data/src/index.ts'],
};

/**
 * `tsc` keeps a bare specifier **verbatim** in the emit (it never rewrites
 * module paths), and a temp build has no `node_modules/@nini/*` to resolve it.
 * Point the emitted `require(...)` at the **same program's** emit of that
 * package, so the test runs the workspace source exactly like Vite does.
 *
 * Call after `tsc -p <project>` and after the `node_modules` symlink; `dir` is
 * the emit subdirectory holding the console's sources (`<buildDir>/apps`).
 */
export function rewriteWorkspaceSpecifiers(dir, buildDir) {
  const targets = new Map(
    Object.entries(WORKSPACE_PATHS).map(([specifier, [entry]]) => [
      specifier,
      // The emit of the same relative path (`src/index.ts` → `src/index.js`).
      path.join(buildDir, entry.replace(/\.ts$/, '.js')),
    ]),
  );
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.js')) continue;
      const source = readFileSync(full, 'utf8');
      let next = source;
      for (const [specifier, target] of targets) {
        const needle = JSON.stringify(specifier);
        if (!next.includes(needle)) continue;
        // A specifier the project could not resolve stays verbatim in the emit
        // and there is no module to point it at. Say which project is short a
        // `paths` entry instead of letting node report a bare MODULE_NOT_FOUND.
        if (!existsSync(target)) {
          throw new Error(
            `${full} imports ${specifier} but the project did not compile it — ` +
              `pass WORKSPACE_PATHS as the project's \`paths\` (see ./compile-ts.mjs)`,
          );
        }
        next = next.split(needle).join(JSON.stringify(target));
      }
      if (next !== source) writeFileSync(full, next);
    }
  };
  walk(dir);
}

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
