#!/usr/bin/env node
/**
 * T1341 — post-build legacy-WebKit check for `apps/web/dist`.
 *
 *   node apps/web/scripts/check-legacy-bundle.mjs [distDir]
 *
 * Vite 8's default `build.target` is `baseline-widely-available` (safari16.4).
 * An Intel Mac on an older macOS has an older WKWebView; a Safari 16.4-only
 * construct in the bundle makes the whole module fail to parse (silent white
 * screen). This script inspects the built output and fails on syntax a Safari 14
 * / ES2020 engine cannot parse:
 *
 *   - regex lookbehind **literals** (`/(?<=…)` / `/(?<!…)`) — Safari 16.4+;
 *   - class static blocks (`static { … }`) — Safari 16.4+;
 *   - private class field declarations (`#x = …`) — Safari 14.1+ (target lower);
 *   - top-level `await` — Safari 15+;
 *   - regex `v` flag — Safari 17+.
 *
 * It also checks that `dist/index.html` carries the inline ES5 diagnostic
 * bootstrap, and lists the other findings/chunk sizes for the report.
 *
 * Not a general ES-version linter: `.at` / `structuredClone` / `Object.hasOwn`
 * are runtime APIs covered by `src/lib/polyfills.ts`, and `?.` / `??` are
 * already lowered/kept by the `safari14` target (Safari 13.1+).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const distDir = path.resolve(process.argv[2] || path.join(webDir, 'dist'));
const assetsDir = path.join(distDir, 'assets');

const problems = [];
const notes = [];

function walkFiles(dir, suffix) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walkFiles(full, suffix));
    else if (entry.endsWith(suffix)) out.push(full);
  }
  return out;
}

function topLevelAwaitCount(source) {
  const file = ts.createSourceFile(
    'bundle.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  let count = 0;
  const visit = (node, inFunction) => {
    const nowInFunction =
      inFunction ||
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isClassStaticBlockDeclaration(node);
    if (ts.isAwaitExpression(node) && !nowInFunction) count += 1;
    ts.forEachChild(node, (child) => visit(child, nowInFunction));
  };
  visit(file, false);
  return count;
}

const indexHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
if (!indexHtml.includes('nini-boot-diagnostic')) {
  problems.push('dist/index.html: inline diagnostic bootstrap missing');
}
if (!indexHtml.includes('nini_desktop_web_log')) {
  problems.push('dist/index.html: Tauri desktop log bridge missing');
}
if (!indexHtml.includes("import './lib/polyfills'") && !/polyfills/.test(indexHtml)) {
  notes.push('dist/index.html: polyfill chunk name not visible (bundled) — fine');
}

let totalBytes = 0;
for (const file of walkFiles(assetsDir, '.js')) {
  const source = readFileSync(file, 'utf8');
  const name = path.relative(distDir, file);
  totalBytes += Buffer.byteLength(source);
  const findings = [];
  const lookbehindLiteral = source.match(/\/(\?<[=!])/g);
  if (lookbehindLiteral)
    findings.push(`${lookbehindLiteral.length} regex lookbehind literal(s) (Safari 16.4+)`);
  const staticBlocks = source.match(/\bstatic\s*\{/g);
  if (staticBlocks) findings.push(`${staticBlocks.length} class static block(s) (Safari 16.4+)`);
  const privateFields = source.match(/#[A-Za-z_$][\w$]*\s*=/g);
  if (privateFields)
    findings.push(`${privateFields.length} private field declaration(s) (Safari 14.1+)`);
  const regexV = source.match(/\/[^\n/]+\/[dgimsuy]*v[dgimsuy]*\s*[;,)\]]/g);
  if (regexV) findings.push(`${regexV.length} regex v flag(s) (Safari 17+)`);
  const topAwait = topLevelAwaitCount(source);
  if (topAwait > 0) findings.push(`${topAwait} top-level await(s) (Safari 15+)`);
  const lookbehindStrings =
    (source.match(/\(\?<[=!]/g) || []).length - (lookbehindLiteral || []).length;
  if (lookbehindStrings > 0) {
    notes.push(
      `${name}: ${lookbehindStrings} lookbehind pattern string(s) inside RegExp(...) — ` +
        'the remark-gfm transform is stripped (remarkGfmCompat) so it is never constructed',
    );
  }
  for (const finding of findings) problems.push(`${name}: ${finding}`);
  notes.push(`${name}: ${(Buffer.byteLength(source) / 1024).toFixed(1)} KB`);
}

const cssFiles = walkFiles(assetsDir, '.css');
for (const file of cssFiles) {
  const source = readFileSync(file, 'utf8');
  const name = path.relative(distDir, file);
  const dvh = (source.match(/\b\d+(?:\.\d+)?dvh\b/g) || []).length;
  const vh = (source.match(/\b\d+(?:\.\d+)?vh\b/g) || []).length;
  notes.push(
    `${name}: ${(Buffer.byteLength(source) / 1024).toFixed(1)} KB, ${dvh} dvh usage(s), ${vh} vh usage(s)`,
  );
}

notes.push(
  `total JS: ${(totalBytes / 1024 / 1024).toFixed(2)} MB (${walkFiles(assetsDir, '.js').length} files)`,
);

for (const note of notes) console.log(`[legacy-bundle] ${note}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`[legacy-bundle] FAIL ${problem}`);
  console.error(
    `[legacy-bundle] FAILED — ${problems.length} Safari 16.4+/compat finding(s) in ${distDir}`,
  );
  process.exit(1);
}
console.log(`[legacy-bundle] PASS — no Safari 16.4+ exclusive syntax found in ${distDir}`);
