#!/usr/bin/env node
/**
 * Security-surface tests for the runtime package itself.
 *
 *   node packages/nini-game-runtime/scripts/security.test.mjs
 *
 * The pack validator is the runtime safety boundary (see pack.test.mjs); this
 * file gates the *package*: pure TS, no ambient APIs, no runtime deps, no
 * dynamic code, no regexes built from pack data, and no prototype pollution
 * through model answers.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadEngine, makePack } from './_helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, '..');
const srcDir = path.join(packageDir, 'src');

const engine = loadEngine();
test.after(() => rmSync(engine.__outDir, { recursive: true, force: true }));

const { LIMITS, validatePack, step, startRun, validateAnswer } = engine;

function sourceFiles() {
  return readdirSync(srcDir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => {
      const raw = readFileSync(path.join(srcDir, name), 'utf8');
      // Comments may name the banned APIs (e.g. explaining why crypto is not
      // imported); only executable text is scanned.
      const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      return { name, text };
    });
}

test('source is free of ambient, impure and dynamic-code APIs', () => {
  const banned = [
    'Math.random',
    'Date.now',
    'new Date',
    'new Function',
    'eval(',
    'fetch(',
    'XMLHttpRequest',
    'require(',
    'window.',
    'document.',
    'localStorage',
    'sessionStorage',
    'navigator.',
    'process.',
    'new RegExp',
    'http.request',
    'child_process',
    'node:fs',
    'node:crypto',
    'crypto.subtle',
  ];
  for (const file of sourceFiles()) {
    for (const token of banned) {
      assert.equal(
        file.text.includes(token),
        false,
        `src/${file.name} must not reference "${token}" (runtime is pure/deterministic)`,
      );
    }
  }
});

test('source has no external imports — only relative modules', () => {
  for (const file of sourceFiles()) {
    const imports = [...file.text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const specifier of imports) {
      assert.ok(
        specifier.startsWith('./'),
        `src/${file.name} imports "${specifier}" — only relative imports are allowed`,
      );
    }
    assert.equal(
      /import\s*\(/.test(file.text),
      false,
      `src/${file.name} must not use dynamic import()`,
    );
  }
});

test('package.json declares no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(Object.keys(pkg.devDependencies), ['typescript']);
  assert.equal(pkg.private, true);
});

test('LIMITS pins the documented numbers from the design', () => {
  assert.equal(LIMITS.packBytes, 256 * 1024);
  assert.equal(LIMITS.scenes, 200);
  assert.equal(LIMITS.vars, 40);
  assert.equal(LIMITS.opsPerTurn, 16);
  assert.equal(LIMITS.branchDepth, 3);
  assert.equal(LIMITS.seats, 8);
  assert.equal(LIMITS.choices, 6);
  assert.equal(LIMITS.endings, 12);
  assert.equal(LIMITS.offersPerTurn, 6);
});

test('a pack cannot smuggle a regex through any predicate or op field', () => {
  const withPredicateRegex = makePack((p) => {
    p.endings = [{ id: 'e', when: { left: 'hp', op: 'eq', right: 1, regex: '^(a+)+$' } }];
  });
  const withOpRegex = makePack((p) => {
    p.scenes.a.turn.then = [{ op: 'narrate', text: 'x', replace: '/a/g' }];
  });
  const withSceneRegex = makePack((p) => {
    p.scenes.a.match = '/.*/';
  });
  for (const pack of [withPredicateRegex, withOpRegex, withSceneRegex]) {
    assert.equal(validatePack(pack).ok, false);
  }
});

test('model answers cannot pollute Object.prototype', () => {
  const pack = makePack((p) => {
    p.vars.verdict = { type: 'string', init: '', scope: 'public', enum: ['yes', 'no'] };
    p.scenes.a = {
      turn: {
        kind: 'text',
        handler: {
          kind: 'ask',
          ask: {
            actor: 'host',
            prompt: 'x',
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['verdict'],
              properties: { verdict: { enum: ['yes', 'no'] } },
            },
            bind: [{ var: 'verdict', path: 'verdict' }],
          },
        },
      },
    };
  });
  const data = JSON.parse('{"verdict":"yes","__proto__":{"niniPwned":true}}');
  const result = step(pack, startRun(pack).state, {
    kind: 'text',
    text: 'q',
    answer: { ok: true, data },
  });
  assert.equal(result.ok, true);
  assert.equal(
    result.state.vars.verdict,
    '',
    'the extra "__proto__" key is rejected by additionalProperties:false',
  );
  assert.ok(result.events.some((event) => event.type === 'warn' && event.code === 'ask-failed'));
  assert.equal({}.niniPwned, undefined);
  assert.equal(Object.prototype.niniPwned, undefined);
});

test('validateAnswer refuses undeclared keys and unsafe schema keys', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['a'],
    properties: { a: { type: 'string', maxLength: 3 } },
  };
  assert.equal(validateAnswer(schema, { a: 'ok' }).ok, true);
  assert.equal(validateAnswer(schema, { a: 'ok', b: 1 }).ok, false);
  assert.equal(validateAnswer(schema, { a: 'toolong' }).ok, false);
  assert.equal(validateAnswer(schema, { a: 1 }).ok, false);
  assert.equal(
    validateAnswer(
      { type: 'object', properties: { a: { type: 'string', pattern: 'x' } } },
      { a: 'x' },
    ).ok,
    false,
  );
});

test('a pack declaring 40 vars / 16 ops is accepted, 41 / 17 is not', () => {
  const atLimit = makePack((p) => {
    p.vars = {};
    for (let i = 0; i < LIMITS.vars; i += 1) {
      p.vars[`v${i}`] = { type: 'int', init: 0, scope: 'public' };
    }
    p.scenes.a.turn.then = Array.from({ length: LIMITS.opsPerTurn }, (_, i) => ({
      op: 'add',
      var: `v${i}`,
      by: 1,
    }));
  });
  assert.equal(validatePack(atLimit).ok, true);

  const over = makePack((p) => {
    p.vars = {};
    for (let i = 0; i < LIMITS.vars + 1; i += 1) {
      p.vars[`v${i}`] = { type: 'int', init: 0, scope: 'public' };
    }
  });
  assert.equal(validatePack(over).ok, false);
});

test('every unknown top-level key is reported, not silently ignored', () => {
  const result = validatePack(
    makePack((p) => {
      p.sandbox = true;
      p.script = 'x';
    }),
  );
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((i) => i.path === 'sandbox'));
  assert.ok(result.issues.some((i) => i.path === 'script'));
});

test('the runtime never exposes an interpret/eval style API', () => {
  const exports = Object.keys(engine);
  for (const name of [
    'eval',
    'compile',
    'run',
    'exec',
    'compileExpression',
    'evaluateExpression',
  ]) {
    assert.equal(exports.includes(name), false, `unexpected export: ${name}`);
  }
  for (const name of [
    'step',
    'startRun',
    'validatePack',
    'projectView',
    'createRunLog',
    'verifyRunLog',
  ]) {
    assert.ok(exports.includes(name), `missing expected export: ${name}`);
  }
});
