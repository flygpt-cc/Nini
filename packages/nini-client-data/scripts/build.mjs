#!/usr/bin/env node
/**
 * Dual build for `@nini/client-data` (open-source slice A).
 *
 *   1. `tsc -p tsconfig.build.esm.json`  → dist/esm/*.js  + dist/esm/**\/*.d.ts
 *   2. `tsc -p tsconfig.build.cjs.json`  → dist/cjs/*.js  (types reuse the ESM .d.ts)
 *   3. dist/cjs/package.json {"type":"commonjs"} — without it Node would read the
 *      package's `"type": "module"` and refuse the CJS files.
 *   4. Rewrite relative specifiers in dist/esm to add the `.js` extension.
 *
 * Why step 4: `module: esnext` + `moduleResolution: bundler` (the only setting
 * that type-checks this source as-is) emits `from '../domain/types'` — valid for
 * a bundler, **invalid for Node ESM**, which requires the extension. Rewriting
 * the emitted artifact keeps `src/` untouched (apps/web aliases `src/index.ts`
 * and Vite resolves extensionless specifiers, so changing the source would break
 * the app). The emitted `.d.ts` get the same treatment so `NodeNext` consumers
 * can resolve the declarations too.
 *
 * Only `src/` is compiled: `scripts/` is test-only and stays out of `dist`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, '..');
const repoRoot = path.resolve(packageDir, '..', '..');
const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const ESM_DIR = path.join(packageDir, 'dist', 'esm');
const CJS_DIR = path.join(packageDir, 'dist', 'cjs');

function build(config) {
  execFileSync(tsc, ['-p', path.join(packageDir, config)], {
    stdio: ['ignore', 'inherit', 'inherit'],
    cwd: packageDir,
  });
}

/** `from './x'` / `import('./x')` / `import './x'` → append `.js` when missing. */
const SPECIFIERS = [
  /\bfrom\s*(['"])(\.[^'"]*)\1/g,
  /\bimport\s*\(\s*(['"])(\.[^'"]*)\1\s*\)/g,
  /\bimport\s*(['"])(\.[^'"]*)\1/g,
];

function addExtensions(dir) {
  let rewritten = 0;
  for (const file of walk(dir)) {
    if (!/\.(js|d\.ts)$/.test(file)) continue;
    const before = readFileSync(file, 'utf8');
    let after = before;
    for (const pattern of SPECIFIERS) {
      after = after.replace(pattern, (match, quote, spec) => {
        if (/\.(js|mjs|cjs|json)$/.test(spec)) return match;
        rewritten += 1;
        return match.replace(`${quote}${spec}${quote}`, `${quote}${spec}.js${quote}`);
      });
    }
    if (after !== before) writeFileSync(file, after);
  }
  return rewritten;
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

function stats(dir) {
  let files = 0;
  let bytes = 0;
  let declarations = 0;
  for (const file of walk(dir)) {
    files += 1;
    bytes += statSync(file).size;
    if (file.endsWith('.d.ts')) declarations += 1;
  }
  return { files, bytes, declarations };
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} kB`;

rmSync(path.join(packageDir, 'dist'), { recursive: true, force: true });

build('tsconfig.build.esm.json');
build('tsconfig.build.cjs.json');

writeFileSync(
  path.join(CJS_DIR, 'package.json'),
  `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`,
);

const rewritten = addExtensions(ESM_DIR);
const esm = stats(ESM_DIR);
const cjs = stats(CJS_DIR);

// `scripts/` must never leak into the published artifact.
const strays = [...walk(ESM_DIR), ...walk(CJS_DIR)]
  .map((file) => path.relative(packageDir, file))
  .filter(
    (file) =>
      // `kernel` belongs here: order -1 (schema version, search-text,
      // timestamps) compiles to its own directory, and leaving it out made
      // every build fail on its own output.
      !/^dist\/(esm|cjs)\/(kernel|domain|application|composition|infrastructure|entries)\//.test(
        file,
      ),
  )
  .filter(
    (file) =>
      !/^dist\/esm\/index\.(js|d\.ts)$|^dist\/cjs\/index\.js$|^dist\/cjs\/package\.json$/.test(
        file,
      ),
  );
if (strays.length > 0) {
  console.error(`build: unexpected files in dist:\n  ${strays.join('\n  ')}`);
  process.exit(1);
}

console.error(`build: dist/esm  ${esm.files} files (${esm.declarations} .d.ts), ${kb(esm.bytes)}`);
console.error(`build: dist/cjs  ${cjs.files} files (types reused from dist/esm), ${kb(cjs.bytes)}`);
console.error(`build: dist      ${esm.files + cjs.files} files, ${kb(esm.bytes + cjs.bytes)}`);
console.error(`build: ${rewritten} relative specifiers rewritten to .js in dist/esm`);
