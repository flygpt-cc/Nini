#!/usr/bin/env node
/**
 * T941 — the deep import is an implicit contract, so pin it with a test.
 *
 *   node apps/mobile/scripts/qrcode-deep-import.test.mjs
 *
 * `src/pairings/qr.ts` imports `qrcode/lib/core/qrcode` instead of `qrcode`:
 * the entry point (`lib/index.js`) pulls `pngjs` → `zlib`, which Metro cannot
 * resolve in React Native, while `lib/core` is plain ECMAScript over its own
 * siblings. That works only because `qrcode@1.5.x` ships **no `exports` field**
 * — a package's `exports` map closes every subpath it does not list, and both
 * Node and Metro (RN 0.79+, exports enabled) honour it.
 *
 * Nothing else guards this: `scripts/*.test.mjs` compile the TypeScript with
 * `tsc` and run it under Node, so the ordinary suite is green either way; the
 * only place the failure surfaces would be a native bundle build. This file
 * turns the assumption into a red test instead:
 *
 *   1. the exact specifier Metro bundles still resolves to that one file;
 *   2. `qrcode` still has no `exports` field — or, if upstream adds one, it
 *      literally enumerates the deep path (a wildcard counts; a `"."`-only
 *      map does not);
 *   3. the core folder has not grown a `require` of `pngjs` / `zlib` / `canvas`,
 *      i.e. it is still the dependency-free half we picked it for.
 *
 * Resolution goes through `apps/mobile/package.json`, the same upward walk Metro
 * performs from `src/pairings/qr.ts`, so a hoisting or layout change is covered
 * too.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
/** Mirrors the resolver base of `src/pairings/qr.ts`. */
const requireFromApp = createRequire(path.join(appRoot, 'package.json'));

const DEEP_IMPORT = 'qrcode/lib/core/qrcode';

/** `…/node_modules/qrcode/lib/core/qrcode.js` → `…/node_modules/qrcode`. */
function qrcodePackageDir() {
  return path.resolve(path.dirname(requireFromApp.resolve(DEEP_IMPORT)), '..', '..');
}

function qrcodePackageJson() {
  return JSON.parse(readFileSync(path.join(qrcodePackageDir(), 'package.json'), 'utf8'));
}

const NOT_FOR_REACT_NATIVE = ['pngjs', 'zlib', 'canvas'];

// ----------------------------------------------------------------- 1. resolves
test('the exact specifier `qr.ts` bundles still resolves to the core file', () => {
  const file = requireFromApp.resolve(DEEP_IMPORT);
  assert.ok(existsSync(file), `${file} does not exist`);
  assert.match(file, /[\\/]qrcode[\\/]lib[\\/]core[\\/]qrcode\.js$/);
  assert.equal(qrcodePackageJson().name, 'qrcode');
});

// ------------------------------------------- 2. no `exports` map closing it off
/**
 * Subpath keys of an `exports` field (`"."`, `"./lib/core/*"`, …). A string or
 * a condition-only object means "the root only" and yields `["."]`.
 */
function subpathKeys(exportsField) {
  if (typeof exportsField === 'string') return ['.'];
  if (Array.isArray(exportsField)) return exportsField.flatMap(subpathKeys);
  if (exportsField && typeof exportsField === 'object') {
    const keys = Object.keys(exportsField);
    if (keys.some((k) => k.startsWith('.'))) return keys.filter((k) => k.startsWith('.'));
    return ['.'];
  }
  return [];
}

/** Does `exportsField` admit `./qrcode/lib/core/qrcode`-style subpath `subpath`? */
function exportsAllows(exportsField, subpath) {
  const wanted = subpath.startsWith('./') ? subpath : `./${subpath}`;
  return subpathKeys(exportsField).some((key) => {
    if (key === wanted) return true;
    if (!key.includes('*')) return false;
    const pattern = key
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${pattern}$`).test(wanted);
  });
}

test('`qrcode` does not hide the deep path behind an `exports` field', () => {
  const pkg = qrcodePackageJson();
  if (pkg.exports === undefined) {
    // The version we rely on: every subpath is reachable, as the comment in
    // `qr.ts` says. Upstream adding `exports` is the change this test exists for.
    assert.ok(true, 'no `exports` field — deep paths are open');
    return;
  }
  assert.ok(
    exportsAllows(pkg.exports, './lib/core/qrcode'),
    `qrcode@${pkg.version} added an \`exports\` field that does not list ` +
      `\`./lib/core/qrcode\`; the Metro bundle will fail with ` +
      `ERR_PACKAGE_PATH_NOT_EXPORTED. exports = ${JSON.stringify(pkg.exports)}`,
  );
});

// ------------------------------------- 3. the core half stays React-Native-safe
test('the core folder does not require `pngjs` / `zlib` / `canvas`', () => {
  const coreDir = path.join(qrcodePackageDir(), 'lib', 'core');
  const offenders = [];
  for (const entry of readdirSync(coreDir)) {
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(path.join(coreDir, entry), 'utf8');
    for (const mod of NOT_FOR_REACT_NATIVE) {
      const pattern = new RegExp(`require\\(['"]${mod}['"]\\)`);
      if (pattern.test(source)) offenders.push(`${entry} requires ${mod}`);
    }
  }
  assert.deepEqual(offenders, [], offenders.join('; '));
});
