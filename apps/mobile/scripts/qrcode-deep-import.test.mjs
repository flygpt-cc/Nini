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
 * Resolution goes through `apps/mobile/package.json`, the same upward walk
 * Node/Metro perform from `src/pairings/qr.ts`, so a hoisting or layout change
 * is covered too.
 *
 * T946 — the blind spot T941 itself flagged: Node and Metro evaluate different
 * `exports` **conditions**. Verified against the installed toolchain
 * (`metro@0.87.3`, `@expo/metro-config@58.0.24`):
 *
 *   - Metro builds the condition set as
 *     `{"default", isESMImport ? "import" : "require", ...unstable_conditionNames,
 *     ...unstable_conditionsByPlatform[platform]}` —
 *     `node_modules/metro-resolver/src/utils/matchSubpathFromExportsLike.js`.
 *   - Expo's native client (ios/android) sets `unstable_conditionsByPlatform`
 *     to `["react-native"]` and leaves `unstable_conditionNames` empty —
 *     `node_modules/@expo/metro-config/build/ExpoMetroConfig.js` (the `node`
 *     condition is only added for `environment === 'node' | 'react-server'`
 *     in `@expo/cli/.../withMetroPlatform.js`).
 *   - Node's resolver includes `node`, `require`/`import`, `default` — but not
 *     `react-native`.
 *
 * So an upstream `exports` that lists `./lib/core/*` only under `{node: …}` is
 * resolved by Node and **not matched** by Metro's condition reducer
 * (`reduceExportsLikeMap` → `reduceConditionalExport` yields no target →
 * `PackagePathNotExportedError`). Metro 0.87 currently catches that error and
 * falls back to hierarchical file resolution with a warning
 * (`metro-resolver/src/resolve.js` `resolve` / `resolvePackage`), so today's
 * bundle survives *with warnings* as long as the file still sits at the old
 * path — but that fallback is a backwards-compatibility escape hatch, not a
 * guarantee, and a future Metro/Expo can drop it. The guard below therefore
 * checks the target under **Metro's native conditions**, not merely that some
 * condition key exists: `exportsAllows` alone would wrongly accept the
 * `{node: …}`-only map (pinned in the synthetic test below).
 *
 * Measured 2026-12-15 with the card's exact map applied to a local copy of
 * `qrcode@1.5.4` (`{".":"./lib/index.js","./lib/core/*":{"node":"./lib/core/*.js"}}`):
 *   - Node: `require.resolve('qrcode/lib/core/qrcode')` → the file, `create()`
 *     produced version 1 / size 21;
 *   - Metro (`expo export --platform ios`): exit 0, 1104 modules, **with**
 *     `WARN Attempted to import … no match was resolved for this request
 *     (platform = ios). Falling back to file-based resolution…` — i.e. the
 *     condition gap is real (Metro did not match `node`), today's bundle only
 *     survives because of the fallback warning path, not because it resolved.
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

/**
 * T946 — the conditions Metro evaluates when bundling the native client
 * (iOS/Android): `require` (the app is CJS-transformed), `react-native` from
 * `unstable_conditionsByPlatform`, and `default`. `node` is **not** one of
 * them (see the file header for the exact source lines).
 */
const METRO_NATIVE_CONDITIONS = new Set(['default', 'require', 'react-native']);

/** Mirror `metro-resolver/src/utils/reduceExportsLikeMap.js` for one value. */
function reduceConditionalExport(value, conditions) {
  let current = value;
  while (current != null && typeof current !== 'string') {
    if (Array.isArray(current)) {
      // Metro's normalizer rejects nested arrays; keep the first string as a
      // conservative approximation so malformed maps never "pass".
      current = current.find((item) => typeof item === 'string') ?? null;
      continue;
    }
    if (typeof current !== 'object') return null;
    let next = null;
    for (const key of Object.keys(current)) {
      if (conditions.has(key)) {
        next = current[key];
        break;
      }
    }
    current = next;
  }
  return typeof current === 'string' ? current : null;
}

/** The resolved target for a subpath under given conditions, or `null`. */
function resolveSubpathTarget(exportsField, subpath, conditions) {
  const wanted = subpath.startsWith('./') ? subpath : `./${subpath}`;
  if (typeof exportsField === 'string') {
    return wanted === '.' ? exportsField : null;
  }
  if (Array.isArray(exportsField)) {
    for (const item of exportsField) {
      const target = resolveSubpathTarget(item, subpath, conditions);
      if (target) return target;
    }
    return null;
  }
  if (!exportsField || typeof exportsField !== 'object') return null;
  const keys = Object.keys(exportsField);
  if (!keys.some((key) => key.startsWith('.'))) {
    // A condition-only object is the root export.
    return wanted === '.' ? reduceConditionalExport(exportsField, conditions) : null;
  }
  if (Object.hasOwn(exportsField, wanted)) {
    return reduceConditionalExport(exportsField[wanted], conditions);
  }
  // Metro matches the longest wildcard key by base length (then key length).
  const patterns = keys
    .filter((key) => key.startsWith('.') && key.includes('*'))
    .map((key) => ({ key, base: key.indexOf('*') }))
    .sort((a, b) => b.base - a.base || b.key.length - a.key.length);
  for (const { key } of patterns) {
    const [base, trailer] = key.split('*');
    if (!wanted.startsWith(base)) continue;
    if (trailer && !wanted.endsWith(trailer)) continue;
    if (wanted.length < key.length) continue;
    const target = reduceConditionalExport(exportsField[key], conditions);
    if (target == null) return null;
    const matched = wanted.slice(base.length, wanted.length - trailer.length);
    return target.replaceAll('*', matched);
  }
  return null;
}

/** Metro-native resolution: the deep path must resolve under Metro's conditions. */
function metroExportsAllows(exportsField, subpath) {
  const target = resolveSubpathTarget(exportsField, subpath, METRO_NATIVE_CONDITIONS);
  return typeof target === 'string' && target.startsWith('./');
}

test('T946: the condition blind spot is real — the guard evaluates Metro conditions', () => {
  // The exact map the card asks about: Node resolves `./lib/core/*` through the
  // `node` condition, Metro's native conditions have no `node`.
  const nodeOnly = {
    '.': './lib/index.js',
    './lib/core/*': { node: './lib/core/*.js' },
  };
  // T941's key-level check (still used as the first gate) accepted this map.
  assert.equal(exportsAllows(nodeOnly, './lib/core/qrcode'), true);
  // Node itself resolves it (the subpath target exists under `node`).
  assert.equal(
    resolveSubpathTarget(nodeOnly, './lib/core/qrcode', new Set(['node', 'require', 'default'])),
    './lib/core/qrcode.js',
  );
  // Metro (native client) does NOT: no target for the subpath.
  assert.equal(metroExportsAllows(nodeOnly, './lib/core/qrcode'), false);
  assert.equal(
    resolveSubpathTarget(nodeOnly, './lib/core/qrcode', METRO_NATIVE_CONDITIONS),
    null,
  );
  // Supported shapes Metro does evaluate:
  assert.equal(
    metroExportsAllows({ '.': './lib/index.js', './lib/core/*': { default: './lib/core/*.js' } }, './lib/core/qrcode'),
    true,
  );
  assert.equal(
    metroExportsAllows(
      { '.': './lib/index.js', './lib/core/*': { node: './x.js', default: './lib/core/*.js' } },
      './lib/core/qrcode',
    ),
    true,
  );
  assert.equal(
    metroExportsAllows({ '.': './lib/index.js', './lib/core/*': { 'react-native': './lib/core/*.js' } }, './lib/core/qrcode'),
    true,
  );
  // An `import`-only map is not what Metro's CJS require path evaluates.
  assert.equal(
    metroExportsAllows({ '.': './lib/index.js', './lib/core/*': { import: './lib/core/*.js' } }, './lib/core/qrcode'),
    false,
  );
  // A `"."`-only map still closes the deep path.
  assert.equal(metroExportsAllows({ '.': './lib/index.js' }, './lib/core/qrcode'), false);
  // Metro's longest-prefix wildcard selection.
  assert.equal(
    metroExportsAllows(
      {
        '.': './lib/index.js',
        './lib/*': { default: './wrong/*.js' },
        './lib/core/*': { default: './lib/core/*.js' },
      },
      './lib/core/qrcode',
    ),
    true,
  );
});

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
  // T946 — the key-level check above is not enough: the subpath must resolve
  // under the conditions Metro's native client actually evaluates
  // (`default` / `require` / `react-native`). A `{node: …}`-only target passes
  // Node and fails Metro's condition reducer (Metro 0.87 then falls back
  // hierarchically with a warning, but we must not depend on that fallback).
  assert.ok(
    metroExportsAllows(pkg.exports, './lib/core/qrcode'),
    `qrcode@${pkg.version} exposes \`./lib/core/qrcode\` only behind a condition ` +
      `Metro does not evaluate (Node resolves it, Metro's native conditions ` +
      `are default/require/react-native). exports = ${JSON.stringify(pkg.exports)}`,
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
