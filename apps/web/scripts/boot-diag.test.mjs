#!/usr/bin/env node
/**
 * T1341 — old-WebKit boot compatibility contract (no browser, no bundler).
 *
 *   node apps/web/scripts/boot-diag.test.mjs
 *
 * Pins the parts that keep an Intel Mac on an older macOS WebKit from showing a
 * silent white screen:
 *
 *   1. `vite.config.ts` pins `build.target` / `build.cssTarget` below Vite 8's
 *      default `baseline-widely-available` (safari16.4) — Safari 14 / ES2020;
 *   2. every inline `<script>` in `index.html` (including the T1341 diagnostic
 *      bootstrap) is **ES5 syntax** — a single arrow function / `const` / `?.`
 *      / template literal would make the diagnostic itself fail to parse;
 *   3. the inline bootstrap wires error (capture), unhandledrejection, the
 *      8 s watchdog, `__NINI_DIAG__` / `__NINI_DIAG_CLEAR__` and the Tauri
 *      `nini_desktop_web_log` bridge;
 *   4. `main.tsx` imports `./lib/polyfills` as its **first** line, marks
 *      `__NINI_BOOTED__ = true` after render and clears the diagnostic layer;
 *   5. `polyfills.ts` actually installs the Safari 14-missing APIs — proven by
 *      running the transpiled module inside a `vm` context with those APIs
 *      deleted (not just grepping for names);
 *   6. `remarkGfmCompat` strips the lookbehind regex transform from remark-gfm
 *      while autolinks still render as links, and the desktop injection script
 *      `apps/desktop/src-tauri/src/web_diag.js` is ES5 with the same hooks;
 *   7. the `dvh` layout declarations keep a `vh` fallback line.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const read = (relative) => readFileSync(path.join(repoRoot, relative), 'utf8');

const indexHtml = read('apps/web/index.html');
const mainTsx = read('apps/web/src/main.tsx');
const polyfillsTs = read('apps/web/src/lib/polyfills.ts');
const viteConfig = read('apps/web/vite.config.ts');
const indexCss = read('apps/web/src/index.css');
const desktopDiag = read('apps/desktop/src-tauri/src/web_diag.js');

/* -------------------------------------------------------------------------- */
/* ES5 syntax gate (TypeScript AST, not a regex)                               */
/* -------------------------------------------------------------------------- */

function es5Problems(source, label) {
  const file = ts.createSourceFile(
    `${label}.js`,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const problems = [];
  const note = (node, what) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    problems.push(`${what} at ${label}:${line + 1}`);
  };
  const visit = (node) => {
    if (
      ts.isVariableDeclarationList(node) &&
      node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)
    ) {
      note(node, 'let/const');
    }
    if (ts.isArrowFunction(node)) note(node, 'arrow function');
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      note(node, 'template literal');
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) note(node, 'class');
    if (ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) note(node, 'spread');
    if (ts.isShorthandPropertyAssignment(node)) note(node, 'shorthand property');
    if (ts.isMethodDeclaration(node)) note(node, 'method shorthand');
    if (ts.isComputedPropertyName(node)) note(node, 'computed property');
    if (ts.isForOfStatement(node)) note(node, 'for...of');
    if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
      note(node, 'destructuring');
    }
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node)
    ) {
      note(node, 'module syntax');
    }
    if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) note(node, 'await/yield');
    if (ts.isMetaProperty(node)) note(node, 'new.target/import.meta');
    if (ts.isBigIntLiteral(node)) note(node, 'BigInt literal');
    if (ts.isCatchClause(node) && !node.variableDeclaration) note(node, 'optional catch binding');
    if (node.questionDotToken) note(node, 'optional chaining');
    if (node.asteriskToken && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))) {
      note(node, 'generator function');
    }
    if (
      node.modifiers &&
      node.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      note(node, 'async function');
    }
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.QuestionQuestionEqualsToken ||
        operator === ts.SyntaxKind.BarBarEqualsToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
        operator === ts.SyntaxKind.AsteriskAsteriskToken ||
        operator === ts.SyntaxKind.AsteriskAsteriskEqualsToken
      ) {
        note(node, 'ES2016+/ES2020+ operator');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return problems;
}

function inlineScripts(html) {
  const scripts = [];
  const pattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) scripts.push(match[1]);
  return scripts;
}

/* -------------------------------------------------------------------------- */
/* 1. build target                                                              */
/* -------------------------------------------------------------------------- */

test('vite build target is pinned to Safari 14 / ES2020 (not Vite 8 default)', () => {
  // Strip comments so the explanatory note about the old default doesn't count.
  const config = viteConfig.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  assert.match(config, /target:\s*\[[^\]]*safari14/);
  assert.match(config, /cssTarget:\s*\[[^\]]*safari14/);
  assert.match(config, /target:\s*\[[^\]]*'es2020'/);
  assert.doesNotMatch(config, /baseline-widely-available/);
  assert.doesNotMatch(config, /target:\s*'baseline/);
});

/* -------------------------------------------------------------------------- */
/* 2. index.html inline scripts are ES5 + wired                                */
/* -------------------------------------------------------------------------- */

test('every inline script in index.html is ES5 syntax', () => {
  const scripts = inlineScripts(indexHtml);
  assert.ok(
    scripts.length >= 3,
    `expected lang + theme + diagnostic inline scripts, got ${scripts.length}`,
  );
  scripts.forEach((source, index) => {
    const problems = es5Problems(source, `index.html<script#${index + 1}>`);
    assert.deepEqual(problems, [], `non-ES5 syntax in inline script:\n${problems.join('\n')}`);
  });
});

test('index.html bootstrap wires diagnostics, watchdog and desktop log bridge', () => {
  const bootstrap = inlineScripts(indexHtml).find((source) => source.includes('__NINI_DIAG__'));
  assert.ok(bootstrap, 'diagnostic inline script missing');
  assert.match(bootstrap, /window\.__NINI_DIAG__\s*=/);
  assert.match(bootstrap, /window\.__NINI_DIAG_CLEAR__\s*=/);
  assert.match(bootstrap, /window\.__NINI_DIAG__\(/);
  assert.match(bootstrap, /addEventListener\(\s*'error'/);
  assert.match(bootstrap, /unhandledrejection/);
  assert.match(bootstrap, /\},\s*true\s*\)/, 'error listener must capture resource load failures');
  assert.match(bootstrap, /nini_desktop_web_log/);
  assert.match(bootstrap, /__TAURI_INTERNALS__/);
  assert.match(bootstrap, /setTimeout\([\s\S]*8000/);
  assert.match(bootstrap, /__NINI_BOOTED__/);
  assert.match(bootstrap, /nini-boot-diagnostic/);
  assert.match(bootstrap, /Library\/Logs\/Nini\/desktop\.log/);
  // The panel must come before the lang/theme scripts so it exists even if a
  // later script or the bundle never runs.
  const firstInline = inlineScripts(indexHtml)[0];
  assert.match(
    firstInline,
    /__NINI_DIAG__/,
    'diagnostic bootstrap must be the first inline script',
  );
});

test('index.html loads the Cloudflare beacon in browsers only, never in the desktop shell', () => {
  const beacon = inlineScripts(indexHtml).find((source) => source.includes('beacon.min.js'));
  assert.ok(beacon, 'analytics beacon loader inline script missing');
  assert.match(
    beacon,
    /if \(window\.__TAURI_INTERNALS__ \|\| window\.__TAURI__\) return;/,
    'the Tauri desktop shell must skip the website beacon',
  );
  assert.match(beacon, /s\.src = 'https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js'/);
  assert.match(beacon, /data-cf-beacon/);
  assert.match(beacon, /a90a214e0bc64ffe84a59f7c7497dccf/);
  assert.match(beacon, /document\.head\.appendChild\(s\)/);
  // A blocked or slow beacon CDN must not look like a failed boot.
  const bootstrap = inlineScripts(indexHtml).find((source) => source.includes('__NINI_DIAG__'));
  assert.match(bootstrap, /indexOf\('static\.cloudflareinsights\.com'\)/);
});

/* -------------------------------------------------------------------------- */
/* 3. main.tsx boot handshake                                                   */
/* -------------------------------------------------------------------------- */

test('main.tsx imports polyfills first and marks boot after render', () => {
  const firstLine = mainTsx.split('\n')[0].trim();
  assert.equal(firstLine, "import './lib/polyfills';", 'polyfills must be the first import line');
  assert.match(mainTsx, /__NINI_BOOTED__\s*=\s*true/);
  assert.match(mainTsx, /__NINI_DIAG_CLEAR__/);
  assert.match(mainTsx, /__NINI_DIAG__\?\.\('render'/);
  assert.match(mainTsx, /__NINI_DIAG__\?\.\('boot-missing-root'/);
  assert.ok(
    mainTsx.indexOf('__NINI_BOOTED__ = true') > mainTsx.indexOf('createRoot(root).render'),
    'boot flag is set only after render',
  );
});

/* -------------------------------------------------------------------------- */
/* 4. polyfills executed for real in a sandbox with new APIs deleted            */
/* -------------------------------------------------------------------------- */

test('polyfills install the missing APIs without replacing native ones', () => {
  const transpiled = ts.transpileModule(polyfillsTs.replace(/export\s*\{\};?/, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  }).outputText;
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(
    `
      delete Array.prototype.at;
      delete Array.prototype.findLast;
      delete Array.prototype.findLastIndex;
      delete Array.prototype.toSorted;
      delete Array.prototype.toReversed;
      delete Array.prototype.with;
      delete String.prototype.at;
      delete Object.hasOwn;
      delete globalThis.structuredClone;
      delete globalThis.Promise.withResolvers;
      var rngCounter = 0;
      var fakeCrypto = {
        getRandomValues: function (array) {
          rngCounter += 1;
          for (var i = 0; i < array.length; i += 1) array[i] = (i * 17 + 3 + rngCounter * 29) & 255;
          return array;
        }
      };
      Object.defineProperty(globalThis, 'crypto', { value: fakeCrypto, configurable: true });
    `,
    sandbox,
  );
  vm.runInContext(transpiled, sandbox);

  const result = vm.runInContext(
    `JSON.stringify({
      arrayAt: [10, 20, 30].at(-1),
      stringAt: 'abc'.at(-1),
      findLast: [1, 2, 3, 4].findLast((n) => n % 2 === 0),
      findLastIndex: [1, 2, 3, 4].findLastIndex((n) => n % 2 === 1),
      toSorted: [3, 1, 2].toSorted(),
      originalUntouched: (() => { const input = [3, 1, 2]; input.toSorted(); return input.join(',') === '3,1,2'; })(),
      toReversed: [1, 2, 3].toReversed(),
      withValue: (() => { const input = [1, 2, 3]; const out = input.with(-2, 9); return out.join(',') + '|' + input.join(','); })(),
      hasOwn: Object.hasOwn({ a: 1 }, 'a') && !Object.hasOwn({ a: 1 }, 'toString'),
      hasOwnThrows: (() => { try { Object.hasOwn(null, 'a'); return 'no'; } catch (error) { return error instanceof TypeError ? 'yes' : 'no'; } })(),
      replaceAll: 'a-b-a'.replaceAll('a', 'x'),
      replaceAllFn: 'a1a2'.replaceAll('a', (m, offset) => '[' + offset + ']'),
    })`,
    sandbox,
  );
  const parsed = JSON.parse(result);
  assert.deepEqual(parsed, {
    arrayAt: 30,
    stringAt: 'c',
    findLast: 4,
    findLastIndex: 2,
    toSorted: [1, 2, 3],
    originalUntouched: true,
    toReversed: [3, 2, 1],
    withValue: '1,9,3|1,2,3',
    hasOwn: true,
    hasOwnThrows: 'yes',
    replaceAll: 'x-b-x',
    replaceAllFn: '[0]1[2]2',
  });

  // A pre-existing implementation must survive untouched (the polyfill is
  // feature-detected, not unconditional).
  const nativeSandbox = {};
  vm.createContext(nativeSandbox);
  vm.runInContext(
    `globalThis.__nativeSpy = 0;
     Array.prototype.at = function at() { globalThis.__nativeSpy += 1; return 'native'; };`,
    nativeSandbox,
  );
  vm.runInContext(transpiled, nativeSandbox);
  const preserved = vm.runInContext(`({ value: [1, 2].at(0), spy: __nativeSpy })`, nativeSandbox);
  assert.equal(preserved.value, 'native');
  assert.equal(preserved.spy, 1);

  const uuidResult = vm.runInContext(
    `JSON.stringify({
      cloned: structuredClone({ a: [1, 2], b: 'x' }).a[1],
      cloneIsCopy: (() => { const src = { a: 1 }; const copy = structuredClone(src); copy.a = 2; return src.a === 1; })(),
      uuid: crypto.randomUUID(),
      uuidAgain: crypto.randomUUID(),
      version: crypto.randomUUID().charAt(14),
      variant: '89ab'.indexOf(crypto.randomUUID().charAt(19)) >= 0,
      withResolvers: typeof Promise.withResolvers,
    })`,
    sandbox,
  );
  const uuidParsed = JSON.parse(uuidResult);
  assert.equal(uuidParsed.cloned, 2);
  assert.equal(uuidParsed.cloneIsCopy, true);
  assert.match(
    uuidParsed.uuid,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.notEqual(uuidParsed.uuid, uuidParsed.uuidAgain);
  assert.equal(uuidParsed.version, '4');
  assert.equal(uuidParsed.variant, true);
  assert.equal(uuidParsed.withResolvers, 'function');
});

test('polyfills.ts feature-detects instead of overwriting', () => {
  for (const name of [
    'at',
    'findLast',
    'findLastIndex',
    'toSorted',
    'toReversed',
    'with',
    'replaceAll',
    'hasOwn',
    'randomUUID',
    'structuredClone',
    'withResolvers',
  ]) {
    assert.ok(polyfillsTs.includes(name), `polyfill for ${name} missing`);
  }
  assert.match(polyfillsTs, /if \(hasFunction\(target, key\)\) return;/);
  assert.match(polyfillsTs, /typeof globalThis !== 'undefined'/);
});

/* -------------------------------------------------------------------------- */
/* 5. remark-gfm lookbehind transform is stripped                               */
/* -------------------------------------------------------------------------- */

test('remarkGfmCompat strips lookbehind transforms and keeps autolinks working', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const Markdown = (await import('react-markdown')).default;
  const remarkGfmCompat = (await import('../src/lib/remarkGfmCompat.ts')).default;

  // The plugin must remove the function transform (the only one is the
  // autolink transform whose regexes use lookbehind).
  const bag = {};
  const fakeProcessor = {
    data() {
      return bag;
    },
  };
  remarkGfmCompat.call(fakeProcessor, undefined);
  const extensions = bag.fromMarkdownExtensions;
  assert.ok(Array.isArray(extensions) && extensions.length > 0);
  let functionTransforms = 0;
  const walk = (value) => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.transforms)) {
      functionTransforms += value.transforms.filter((fn) => typeof fn === 'function').length;
    }
    if (Array.isArray(value.extensions)) walk(value.extensions);
  };
  walk(extensions);
  assert.equal(functionTransforms, 0, 'autolink lookbehind transform survived');
  assert.ok(Array.isArray(bag.micromarkExtensions) && bag.micromarkExtensions.length > 0);

  const render = (text) =>
    renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: [remarkGfmCompat] }, text));
  const html = render('visit https://example.com/a and mail a@b.com.');
  assert.match(html, /<a href="https:\/\/example\.com\/a">https:\/\/example\.com\/a<\/a>/);
  assert.match(html, /<a href="mailto:a@b\.com">a@b\.com<\/a>/);
  assert.match(render('see www.example.com/x'), /href="http:\/\/www\.example\.com\/x"/);
  const noLink = render('not xhttps://example.com');
  assert.doesNotMatch(noLink, /<a href=/);
});

/* -------------------------------------------------------------------------- */
/* 6. desktop injection script + Tauri command wiring                           */
/* -------------------------------------------------------------------------- */

test('desktop web_diag.js is ES5 and exposes the same diagnostics contract', () => {
  const problems = es5Problems(desktopDiag, 'web_diag.js');
  assert.deepEqual(problems, [], `non-ES5 syntax in web_diag.js:\n${problems.join('\n')}`);
  assert.match(desktopDiag, /__NINI_DIAG__/);
  assert.match(desktopDiag, /__NINI_DIAG_CLEAR__/);
  assert.match(desktopDiag, /nini_desktop_web_log/);
  assert.match(desktopDiag, /unhandledrejection/);
  assert.match(desktopDiag, /addEventListener\(\s*'error'/);
  assert.match(desktopDiag, /__NINI_BOOTED__/);
  assert.match(desktopDiag, /nini-boot-diagnostic/);

  const windows = read('apps/desktop/src-tauri/src/windows.rs');
  assert.match(windows, /web_diag::script\(\)/);
  assert.match(windows, /nini_desktop_web_log/);
  assert.match(windows, /\[nini-desktop\] page loaded window=/);
  const mainRs = read('apps/desktop/src-tauri/src/main.rs');
  assert.match(mainRs, /mod web_log;/);
  assert.match(mainRs, /mod web_diag;/);
  assert.match(mainRs, /commands::nini_desktop_web_log/);
});

/* -------------------------------------------------------------------------- */
/* 7. dvh fallbacks                                                             */
/* -------------------------------------------------------------------------- */

test('every dvh layout declaration has a vh fallback directly above/before it', () => {
  const css = indexCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const shell = /\.shell\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? '';
  assert.match(shell, /height:\s*100vh;\s*height:\s*100dvh;/);
  const connect = /\.connect\s*\{[\s\S]*?\}/.exec(css)?.[0] ?? '';
  assert.match(connect, /min-height:\s*100vh;\s*min-height:\s*100dvh;/);
  assert.match(css, /max-height:\s*min\(320px,\s*45vh\);\s*max-height:\s*min\(320px,\s*45dvh\);/);
  assert.match(css, /max-height:\s*min\(280px,\s*40vh\);\s*max-height:\s*min\(280px,\s*40dvh\);/);
  assert.match(css, /height:\s*min\(75vh,[^;]+;\s*height:\s*min\(75dvh,/);
  assert.match(css, /max-height:\s*28vh;\s*max-height:\s*28dvh;/);
  assert.match(css, /100vh - var\(--composer-dock-h[\s\S]*?100dvh - var\(--composer-dock-h/);
});
