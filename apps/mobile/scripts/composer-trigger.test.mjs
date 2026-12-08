#!/usr/bin/env node
/**
 * Mobile composer trigger regression (no device, no Metro, no Jest).
 *
 *   node apps/mobile/scripts/composer-trigger.test.mjs
 *
 * `src/composer/trigger.ts` is dependency-free TypeScript, so the workspace
 * `tsc` compiles it and node imports the output — the test sees exactly the code
 * the app runs. Pinned here:
 *
 *   1. `/` fires at the start of the input or after whitespace only;
 *   2. `@` fires the same way and survives path segments (`@src/co`);
 *   3. a space closes the token, so `@src/ ` shows no menu;
 *   4. a later `@` owns the menu and replacement is caret-scoped;
 *   5. files insert `@path`, directories insert `@dir/` (the menu stays open);
 *   6. the command set matches the web console's ids, in order.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-composer-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src', 'composer', 'trigger.ts'),
    '--outDir',
    outDir,
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'es2022',
    '--skipLibCheck',
  ],
  { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] },
);

const { applyCompletion, fileInsertion, filterCommands, findTrigger, COMMANDS } = await import(
  pathToFileURL(path.join(outDir, 'trigger.js')).href
);

test('/ fires at the start or after whitespace, not inside a word', () => {
  assert.deepEqual(findTrigger('/', 1), { kind: 'slash', start: 0, query: '' });
  assert.deepEqual(findTrigger('hello /mo', 9), { kind: 'slash', start: 6, query: 'mo' });
  assert.deepEqual(findTrigger('hello\n/mo', 9), { kind: 'slash', start: 6, query: 'mo' });
  assert.equal(findTrigger('a/b', 3), null);
  assert.equal(findTrigger('/new ', 5), null);
});

test('@ fires at a boundary and survives path segments', () => {
  assert.deepEqual(findTrigger('@', 1), { kind: 'at', start: 0, query: '' });
  assert.deepEqual(findTrigger('see @src/ma', 11), { kind: 'at', start: 4, query: 'src/ma' });
  assert.equal(findTrigger('see @src/ma ', 12), null);
  assert.equal(findTrigger('jerry@example.com', 17), null);
});

test('a later @ owns the menu and replacement is caret-scoped', () => {
  const text = 'look at @README.md and @co';
  const trigger = findTrigger(text, text.length);
  assert.deepEqual(trigger, { kind: 'at', start: text.lastIndexOf('@'), query: 'co' });
  const next = applyCompletion(text, text.length, trigger, '@components/');
  assert.equal(next.text, 'look at @README.md and @components/');
  assert.equal(next.caret, next.text.length);

  const first = findTrigger('@a and @b', 2);
  assert.deepEqual(first, { kind: 'at', start: 0, query: 'a' });
  assert.equal(applyCompletion('@a and @b', 2, first, '@alpha.ts').text, '@alpha.ts and @b');
});

test('fileInsertion: files close, directories drill down', () => {
  assert.equal(fileInsertion('src/main.py', 'file', false), '@src/main.py');
  assert.equal(fileInsertion('src/main.py', 'file', true), '@src/main.py ');
  assert.equal(fileInsertion('src', 'dir', false), '@src/');
  assert.deepEqual(findTrigger('@src/', 5), { kind: 'at', start: 0, query: 'src/' });
});

test('command set mirrors the web console', () => {
  assert.deepEqual(
    COMMANDS.map((command) => command.id),
    [
      'new',
      'sessions',
      'model',
      'stop',
      'compact',
      'files',
      'terminal',
      'mcp',
      'import',
      'clear',
      'help',
    ],
  );
  assert.equal(filterCommands('')[0].id, 'new');
  assert.equal(filterCommands('mod')[0].id, 'model');
  assert.equal(filterCommands('cl')[0].id, 'clear');
  assert.deepEqual(filterCommands('zzz'), []);
});
