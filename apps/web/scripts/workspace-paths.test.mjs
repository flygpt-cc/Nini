#!/usr/bin/env node
/**
 * Every throwaway project the node tests build must map the workspace packages
 * it compiles.
 *
 * `apps/web/tsconfig.json` maps `@nini/*` at the package sources; a temp project
 * written to `os.tmpdir()` inherits none of it, so a bare specifier only
 * resolves if that project's own `paths` says where it is. T732 fixed a batch of
 * harnesses that had mapped `@nini/sdk-ts` only and broke the moment the store
 * learned to ask `@nini/client-data` whether a row is a non-core agent. The
 * break was loud but late: TS2307 in the strict projects, MODULE_NOT_FOUND when
 * the `noCheck` emit ran. "Loud" still means "only the test run knows".
 *
 * This file turns the rule into an assertion, by reading the harnesses instead of
 * running them:
 *
 *   1. **resolution** — a module the project compiles that imports `@nini/<pkg>`,
 *      and whose import survives the emit, needs that specifier in the project's
 *      `paths`;
 *   2. **one map for the store** — a project that compiles `src/store/useStore.ts`
 *      must use the shared `WORKSPACE_PATHS`, never a private subset. The store is
 *      the file that keeps acquiring workspace imports; a copy cannot follow.
 *
 * "Survives the emit" is why this is not simply "the closure mentions `@nini/*`":
 * `compileForNode` compiles with `--noCheck` and does not set
 * `verbatimModuleSyntax`, so a type-only import is erased and needs no map.
 * `agent-add` / `agents` / `agent-classes` compile modules that `import type`
 * from the workspace, and they are correct today — demanding a map there would
 * be the false positive that gets an assertion deleted. Under a type-checking
 * project the same type-only import *does* need the map (TS2307), so the mode is
 * part of the rule. A **dynamic** `import('@nini/client-data')` is the same
 * bargain one step later: `localBoot` defers it to the storage seam the tests
 * stub, so its `tsc <file> --noCheck` harness needs no map — but the specifier is
 * still resolved when someone type-checks that project.
 *
 * The scripts are parsed with the same compiler the harness runs (`typescript`,
 * already a devDependency), not with regexes: multi-line `import { … }` lists and
 * `path.join` chains are the norm here, and a gate that mis-parses is worse than
 * no gate. Nothing is compiled — a full suite run already pays that cost, and
 * these are properties of the harness, not of the emit.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { WORKSPACE_PATHS, repoRoot, webDir } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptsDir = here;
const STORE = path.join(webDir, 'src', 'store', 'useStore.ts');

const SHARED_SPECIFIERS = Object.keys(WORKSPACE_PATHS);
/** Thrown when a `path.join(...)` argument is not a literal we can follow. */
class Unresolved extends Error {}

const readSource = (file, kind = ts.ScriptKind.TS) =>
  ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);

/* -------------------------------------------------------------------------- */
/* import classification                                                       */
/* -------------------------------------------------------------------------- */

/**
 * `true` when `tsc` would not emit a `require`/`import` for this declaration:
 * `import type …`, or a named list whose every element carries the inline type
 * modifier (`import { type A, type B }`). A default or namespace binding is
 * always a value, as is a side-effect-only import.
 */
function importIsTypeOnly(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly);
}

/**
 * The `@nini/*` specifiers a source file imports, each as `'value'` (an import
 * that reaches the emit), `'lazy'` (a dynamic import, evaluated only when that
 * code path runs) or `'type'` (erased, but still resolved by a type-checking
 * project).
 *
 * @returns {Map<string, 'value' | 'lazy' | 'type'>}
 */
function workspaceImportsOf(sourceFile) {
  const found = new Map();
  const rank = { type: 0, lazy: 1, value: 2 };
  const note = (specifier, kind) => {
    if (!specifier.startsWith('@nini/')) return;
    // The strongest use wins: one erased use does not cancel one real one.
    const previous = found.get(specifier);
    if (previous && rank[previous] >= rank[kind]) return;
    found.set(specifier, kind);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      note(node.moduleSpecifier.text, importIsTypeOnly(node) ? 'type' : 'value');
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const named = node.exportClause;
      const allTypes =
        !!named &&
        ts.isNamedExports(named) &&
        named.elements.length > 0 &&
        named.elements.every((element) => element.isTypeOnly);
      note(node.moduleSpecifier.text, node.isTypeOnly || allTypes ? 'type' : 'value');
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      note(node.arguments[0].text, 'lazy');
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Relative specifiers (`.ts` sources import extensionless), for the walk. */
function relativeSpecifiersOf(sourceFile) {
  const out = new Set();
  const visit = (node) => {
    const specifier =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : null;
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')) {
      out.add(specifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith('.')
    ) {
      out.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return out;
}

function resolveModule(fromDir, specifier) {
  const base = path.resolve(fromDir, specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.d.ts`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  return (
    candidates.find((candidate) => existsSync(candidate) && /\.(ts|tsx)$/.test(candidate)) ?? null
  );
}

/**
 * Walk a compile entry set, collecting the `@nini/*` specifiers the emit (or the
 * type-checker) will need, and whether the store is part of it.
 *
 * @param {string[]} entries absolute paths, already resolved
 * @param {Map<string, ts.SourceFile>} cache parsed sources shared across units
 */
function closureOf(entries, cache) {
  const files = new Set();
  const workspace = new Map();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || files.has(file) || !existsSync(file)) continue;
    files.add(file);
    const sourceFile = cache.get(file) ?? readSource(file);
    cache.set(file, sourceFile);
    for (const [specifier, kind] of workspaceImportsOf(sourceFile)) {
      const previous = workspace.get(specifier);
      const rank = { type: 0, lazy: 1, value: 2 };
      if (!previous || rank[kind] > rank[previous]) workspace.set(specifier, kind);
    }
    for (const specifier of relativeSpecifiersOf(sourceFile)) {
      const target = resolveModule(path.dirname(file), specifier);
      if (target) queue.push(target);
    }
  }
  return { files: [...files], workspace };
}

/* -------------------------------------------------------------------------- */
/* reading the harness source                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Resolve the `path.*` chains the scripts build their entry lists from
 * (`const webDir = path.resolve(here, '..')`, `const SRC = path.join(webDir,
 * 'src')`). Only literals, `import.meta` and those two helpers are followed;
 * anything else (`mkdtempSync` temp dirs) throws {@link Unresolved} so the caller
 * can decide whether that entry matters.
 */
function evaluator(scriptPath, sourceFile) {
  const constants = new Map();
  // `webDir` / `repoRoot` usually arrive from `./lib/compile-ts.mjs`; seed them
  // so `path.join(webDir, 'src/…')` resolves without a local declaration. A
  // local `const webDir = …` wins over the seed.
  const seeded = new Map([
    ['webDir', webDir],
    ['repoRoot', repoRoot],
  ]);
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        constants.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  const inFlight = new Set();

  const evaluate = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const initializer = constants.get(node.text);
      if (!initializer) {
        if (seeded.has(node.text)) return seeded.get(node.text);
        throw new Unresolved(node.text);
      }
      if (inFlight.has(node.text)) throw new Unresolved(node.text);
      inFlight.add(node.text);
      try {
        return evaluate(initializer);
      } finally {
        inFlight.delete(node.text);
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.getText() === 'import.meta.dirname') {
      return path.dirname(scriptPath);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      // `path.dirname(fileURLToPath(import.meta.url))` — the script's own dir.
      if (
        callee === 'path.dirname' &&
        node.arguments.length === 1 &&
        /fileURLToPath\(\s*import\.meta\.url\s*\)/.test(node.arguments[0].getText())
      ) {
        return path.dirname(scriptPath);
      }
      const args = node.arguments.map(evaluate);
      if (callee === 'path.join') return path.join(...args);
      if (callee === 'path.resolve') return path.resolve(...args);
      throw new Unresolved(callee);
    }
    throw new Unresolved(node.getText().slice(0, 48));
  };

  return {
    evaluate,
    attempt: (node) => {
      try {
        return evaluate(node);
      } catch (error) {
        if (error instanceof Unresolved) return null;
        throw error;
      }
    },
    /** A name declared with `const` in this script, for `include: entries`. */
    declared: (name) => constants.get(name) ?? null,
  };
}

/**
 * The value of an object-literal property, exactly as written (`paths:
 * WORKSPACE_PATHS` must stay an identifier, not become its value).
 */
const propertyOf = (objectLiteral, name) => {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return null;
  for (const property of objectLiteral.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      property.name.getText().replace(/^['"]|['"]$/g, '') === name
    ) {
      return property.initializer;
    }
  }
  return null;
};

/**
 * The initializer behind `{ include }` / `{ include: entries }` / `{ include: [...] }`.
 * A shorthand or identifier is followed to its `const` declaration; anything we
 * cannot read is `null` so the caller can say so instead of skipping the project.
 */
const propertyNodeOf = (objectLiteral, name, declared) => {
  if (!objectLiteral || !ts.isObjectLiteralExpression(objectLiteral)) return null;
  for (const property of objectLiteral.properties) {
    if (ts.isPropertyAssignment(property)) {
      if (property.name.getText().replace(/^['"]|['"]$/g, '') !== name) continue;
      return ts.isIdentifier(property.initializer)
        ? declared(property.initializer.text)
        : property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) {
      return declared(name);
    }
  }
  return null;
};

/**
 * Every way a script forms a compile unit in this suite:
 *
 * - `project`: `writeFileSync(<tmp>/tsconfig.test.json, JSON.stringify({ compilerOptions, include }))`
 *   followed by `tsc -p` (the shape T732 standardised);
 * - `compileForNode`: `compileForNode([...])`, which always runs `tsc` with
 *   `--noCheck` and offers no `paths` at all;
 * - `tscArgs`: `execFileSync(<…>/tsc, [file, file, '--flag', …])`, a file list
 *   instead of a project (older harnesses, e.g. `bottom-tabs`).
 */
function unitsOf(scriptPath) {
  const sourceFile = readSource(scriptPath, ts.ScriptKind.JS);
  const { attempt, declared } = evaluator(scriptPath, sourceFile);
  const units = [];
  const entriesOf = (arrayLiteral) => {
    const resolved = [];
    const unresolved = [];
    for (const element of arrayLiteral.elements) {
      const value = attempt(element);
      if (typeof value === 'string') resolved.push(value);
      else unresolved.push(element.getText().replace(/\s+/g, ' '));
    }
    return { resolved, unresolved };
  };
  /** Follow `include: entries` to the `const entries = [...]` it names. */
  const arrayOf = (node) => {
    if (!node) return null;
    if (ts.isArrayLiteralExpression(node)) return node;
    if (ts.isIdentifier(node)) {
      const declaredNode = declared(node.text);
      return declaredNode && ts.isArrayLiteralExpression(declaredNode) ? declaredNode : null;
    }
    return null;
  };

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      if (callee === 'writeFileSync') {
        const payload = node.arguments[1];
        if (
          payload &&
          ts.isCallExpression(payload) &&
          payload.expression.getText() === 'JSON.stringify'
        ) {
          const object = payload.arguments[0];
          // Only a tsconfig-shaped object is a compile unit; other `JSON.stringify`
          // writes (fixtures, data) are none of this rule's business.
          const tsconfig =
            ts.isObjectLiteralExpression(object) &&
            (propertyOf(object, 'include') || propertyOf(object, 'compilerOptions'));
          if (!tsconfig) {
            ts.forEachChild(node, visit);
            return;
          }
          const include = arrayOf(propertyNodeOf(object, 'include', declared));
          if (!include) {
            units.push({
              kind: 'unreadable',
              reason: 'its `include` list is not an array literal',
            });
          } else {
            const compilerOptions = propertyOf(object, 'compilerOptions');
            const pathsNode = propertyOf(compilerOptions, 'paths');
            let mapping = null;
            if (pathsNode && ts.isIdentifier(pathsNode) && pathsNode.text === 'WORKSPACE_PATHS') {
              mapping = { shared: true, specifiers: SHARED_SPECIFIERS };
            } else if (pathsNode && ts.isObjectLiteralExpression(pathsNode)) {
              mapping = {
                shared: false,
                specifiers: pathsNode.properties
                  .filter((property) => ts.isPropertyAssignment(property))
                  .map((property) => property.name.getText().replace(/^['"]|['"]$/g, '')),
              };
            }
            const noCheck = propertyOf(compilerOptions, 'noCheck');
            units.push({
              kind: 'project',
              entries: entriesOf(include),
              mapping,
              typeChecks: !(noCheck && noCheck.getText() === 'true'),
            });
          }
        }
      } else if (callee === 'compileForNode') {
        const list = arrayOf(node.arguments[0]);
        if (!list) {
          units.push({
            kind: 'unreadable',
            reason: 'its compileForNode() entry list is not an array literal',
          });
        } else {
          units.push({
            kind: 'compileForNode',
            entries: entriesOf(list),
            mapping: null,
            typeChecks: false, // `compileForNode` always passes `--noCheck`
          });
        }
      } else if (callee === 'execFileSync' && /tsc/.test(node.arguments[0]?.getText() ?? '')) {
        const argv = arrayOf(node.arguments[1]);
        if (argv && ts.isArrayLiteralExpression(argv)) {
          const files = [];
          let noCheck = false;
          for (const element of argv.elements) {
            const value = attempt(element);
            if (value === '--noCheck') noCheck = true;
            if (typeof value === 'string' && /\.(ts|tsx)$/.test(value) && existsSync(value))
              files.push(value);
          }
          if (files.length > 0) {
            units.push({
              kind: 'tscArgs',
              entries: { resolved: files, unresolved: [] },
              mapping: null,
              typeChecks: !noCheck,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return units;
}

/* -------------------------------------------------------------------------- */
/* the two rules                                                               */
/* -------------------------------------------------------------------------- */

const cache = new Map();
const scripts = readdirSync(scriptsDir)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort();

const resolutionProblems = [];
const storeProblems = [];
let unitsSeen = 0;
let entriesSeen = 0;
const storeUnits = [];

for (const name of scripts) {
  const scriptPath = path.join(scriptsDir, name);
  for (const unit of unitsOf(scriptPath)) {
    unitsSeen += 1;
    if (unit.kind === 'unreadable') {
      // A compile unit we cannot read is a hole in the rule, not a pass. Say so:
      // a computed `include` list is exactly how the next regression would hide.
      resolutionProblems.push(
        `${name}: ${unit.reason}, so this file cannot prove the project maps what it compiles.\n` +
          '    Keep the list inline (`include: [path.join(webDir, …)]`) or a `const` array literal.',
      );
      continue;
    }
    entriesSeen += unit.entries.resolved.length;
    // A `project` points at repo sources; an entry we cannot resolve there is a
    // broken include list, not a temp slice, and must not be skipped silently.
    if (unit.kind === 'project' && unit.entries.unresolved.length > 0) {
      resolutionProblems.push(
        `${name}: include entry ${unit.entries.unresolved.join(', ')} is not a path this file can follow — ` +
          'the scanner cannot prove the project maps what it compiles.',
      );
      continue;
    }
    const closure = closureOf(unit.entries.resolved, cache);
    const where =
      unit.kind === 'project'
        ? 'project'
        : unit.kind === 'compileForNode'
          ? 'compileForNode() call'
          : 'tsc file list';

    const needed = [...closure.workspace].filter(([, kind]) => kind === 'value' || unit.typeChecks);
    const missing = needed.filter(
      ([specifier]) => !(unit.mapping?.specifiers ?? []).includes(specifier),
    );
    if (missing.length > 0) {
      const what = missing.map(([specifier, kind]) => `${specifier} (${kind} import)`).join(', ');
      const onlyShared = missing.every(([specifier]) => SHARED_SPECIFIERS.includes(specifier));
      const remedy =
        unit.kind === 'compileForNode' || !onlyShared
          ? '    Compile it through a tsconfig project with the mapping in `paths` —\n' +
            '    `WORKSPACE_PATHS` (./lib/compile-ts.mjs) covers ' +
            SHARED_SPECIFIERS.join(' + ') +
            ';\n' +
            '    a package subpath (e.g. `@nini/client-data/sqlite`) needs its own explicit entry,\n' +
            '    the way apps/web/tsconfig.json maps it.'
          : "    Add `paths: WORKSPACE_PATHS` — `import { WORKSPACE_PATHS } from './lib/compile-ts.mjs'`.";
      resolutionProblems.push(
        `${name}: the ${where} compiles a module that imports ${what}, and its ${
          unit.mapping ? '`paths` does not map it' : 'project has no `paths`'
        }.\n` +
          (unit.kind === 'compileForNode'
            ? '    compileForNode() runs `tsc --noCheck` and takes no `paths`: the emit keeps the bare\n' +
              '    specifier and node fails at MODULE_NOT_FOUND.\n'
            : '') +
          remedy,
      );
    }

    if (closure.files.includes(STORE)) {
      storeUnits.push({ name, unit });
      if (unit.kind === 'compileForNode' || unit.kind === 'tscArgs') {
        storeProblems.push(
          `${name}: compiles src/store/useStore.ts through ${unit.kind}, which cannot map the store's ` +
            'workspace imports. Use a tsconfig project with `paths: WORKSPACE_PATHS`.',
        );
      } else if (!unit.mapping?.shared) {
        storeProblems.push(
          `${name}: compiles src/store/useStore.ts with ${
            unit.mapping
              ? `a private \`paths\` map (${unit.mapping.specifiers.join(', ')})`
              : 'no `paths`'
          }.\n` +
            '    Use the shared `WORKSPACE_PATHS`: the store is where workspace imports land\n' +
            '    (T732 added @nini/client-data), and a copy cannot follow the next one.',
        );
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* assertions                                                                  */
/* -------------------------------------------------------------------------- */

test('a type-only import is told apart from one that reaches the emit', () => {
  const parse = (source) =>
    ts.createSourceFile('inline.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  assert.equal(
    workspaceImportsOf(parse(`import type { A } from '@nini/sdk-ts';`)).get('@nini/sdk-ts'),
    'type',
  );
  assert.equal(
    workspaceImportsOf(parse(`import { type A, type B } from '@nini/client-data';`)).get(
      '@nini/client-data',
    ),
    'type',
  );
  assert.equal(
    workspaceImportsOf(parse(`import { type A, B } from '@nini/client-data';`)).get(
      '@nini/client-data',
    ),
    'value',
  );
  assert.equal(workspaceImportsOf(parse(`import '@nini/sdk-ts';`)).get('@nini/sdk-ts'), 'value');
  assert.equal(
    workspaceImportsOf(parse(`import * as ns from '@nini/sdk-ts';`)).get('@nini/sdk-ts'),
    'value',
  );
  assert.equal(
    workspaceImportsOf(parse(`import def from '@nini/sdk-ts';`)).get('@nini/sdk-ts'),
    'value',
  );
  assert.equal(
    workspaceImportsOf(parse(`import type * as ns from '@nini/sdk-ts';`)).get('@nini/sdk-ts'),
    'type',
  );
});

test('the scanner still sees the harnesses it is meant to police', () => {
  // A parser that quietly stops matching would make both rules below pass on an
  // empty set. Pin the scale, so a refactor that renames a helper is caught here
  // rather than by the bug the assertion exists to prevent.
  assert.ok(unitsSeen >= 60, `expected the suite to build >= 60 compile units, saw ${unitsSeen}`);
  assert.ok(entriesSeen >= 200, `expected >= 200 compile entries, saw ${entriesSeen}`);
  assert.ok(
    storeUnits.length >= 25,
    `expected >= 25 units to compile src/store/useStore.ts, saw ${storeUnits.length} — ` +
      'if the store was renamed, update STORE in this file',
  );
});

test('every compiled module has its workspace packages mapped', () => {
  assert.deepEqual(resolutionProblems, [], `\n${resolutionProblems.join('\n\n')}\n`);
});

test('a project that compiles the store uses the shared WORKSPACE_PATHS', () => {
  assert.deepEqual(storeProblems, [], `\n${storeProblems.join('\n\n')}\n`);
});
