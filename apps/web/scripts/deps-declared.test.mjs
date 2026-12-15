#!/usr/bin/env node
/**
 * Every third-party package imported by an `apps/web/scripts/**` file must be
 * declared in `apps/web/package.json` (T1100).
 *
 * Why this test exists
 * --------------------
 * 31 scripts (and `lib/e2e-harness.mjs`, the shared CDP client) do
 * `import WS from 'ws'`, and `apps/web/package.json` did not declare `ws`: it
 * only worked because the mobile workspace's `@react-native/dev-middleware`
 * happened to hoist `ws@7.5.14` into the root `node_modules`. If that package
 * drops the dependency, upgrades, or pnpm's hoisting changes, every browser E2E
 * script fails at import time with
 * `Cannot find package 'ws' imported from …` — a message that names the
 * symptom (the script) and not the cause (missing declaration).
 *
 * This is the generic guard, not a `ws` assertion: it parses the real import
 * graph of `apps/web/scripts/**` (TypeScript parser, so comments/strings that
 * merely look like imports are not counted), maps every bare specifier to its
 * package root (`react-dom/server` → `react-dom`), skips relative paths, Node
 * builtins and workspace packages, and requires the rest to appear in the
 * web package's `dependencies` / `devDependencies` (or optional/peer).
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '..', '..');
const SCRIPTS_DIR = path.join(HERE);

const BUILTINS = new Set(
  builtinModules.flatMap((name) => [name, name.replace(/^node:/, ''), `node:${name}`]),
);

function walk(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walk(full));
    else if (/\.(mjs|cjs|js)$/.test(name)) found.push(full);
  }
  return found.sort();
}

/** Module specifiers a file really imports / re-exports (AST, not grep). */
function specifiersOf(file) {
  const source = readFileSync(file, 'utf8');
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const specs = [];
  const literal = (node) => (node && ts.isStringLiteral(node) ? node.text : null);
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = literal(node.moduleSpecifier);
      if (spec) specs.push(spec);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = literal(node.arguments[0]);
      if (spec) specs.push(spec);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specs;
}

/** `react-dom/server` → `react-dom`; `@scope/pkg/sub` → `@scope/pkg`. */
function packageRoot(specifier) {
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/');
  return specifier.split('/')[0];
}

function workspacePackageNames() {
  const names = new Set();
  for (const base of ['apps', 'packages']) {
    const dir = path.join(REPO_ROOT, base);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const manifest = path.join(dir, entry, 'package.json');
      if (!existsSync(manifest)) continue;
      try {
        const name = JSON.parse(readFileSync(manifest, 'utf8')).name;
        if (name) names.add(name);
      } catch {
        /* a broken manifest is another test's problem */
      }
    }
  }
  return names;
}

function declaredPackages() {
  const manifest = JSON.parse(readFileSync(path.join(WEB_DIR, 'package.json'), 'utf8'));
  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
}

/** Bare third-party package imports: `{ packageRoot: [relative files] }`. */
export function thirdPartyImports() {
  const workspace = workspacePackageNames();
  const imports = new Map();
  for (const file of walk(SCRIPTS_DIR)) {
    for (const spec of specifiersOf(file)) {
      if (spec.startsWith('.') || spec.startsWith('/')) continue;
      if (BUILTINS.has(spec)) continue;
      const pkg = packageRoot(spec);
      if (BUILTINS.has(pkg) || workspace.has(pkg)) continue;
      const list = imports.get(pkg) ?? [];
      list.push(path.relative(SCRIPTS_DIR, file));
      imports.set(pkg, list);
    }
  }
  return imports;
}

test('every third-party package imported by apps/web/scripts is declared in apps/web/package.json', () => {
  const declared = declaredPackages();
  const imports = thirdPartyImports();
  const missing = [...imports.entries()]
    .filter(([pkg]) => !declared.has(pkg))
    .map(([pkg, files]) => `${pkg} (imported by ${[...new Set(files)].join(', ')})`);
  assert.deepEqual(
    missing,
    [],
    `apps/web/package.json is missing devDependencies for: ${missing.join('; ')}. ` +
      'A hoisted transitive dependency can vanish in any unrelated PR; declare it explicitly.',
  );
});

test('the guard actually sees the scripts (the import walk is not empty)', () => {
  const imports = thirdPartyImports();
  // A silently empty AST walk would make the assertion above vacuously green.
  assert.ok(imports.size >= 1, 'expected at least one third-party import under apps/web/scripts');
  assert.ok(imports.has('ws'), 'ws is imported by the e2e harness and scripts');
});
