#!/usr/bin/env node
/**
 * Composer trigger + completion regression (pure text math, no browser).
 *
 *   node apps/web/scripts/composer-trigger.test.mjs
 *
 * `src/lib/composerTrigger.ts` and `src/lib/composerCommands.ts` are plain
 * TypeScript, so node's type stripping imports them directly. Pinned here:
 *
 *   1. `/` only fires at the start of the input or after whitespace;
 *   2. `@` fires the same way, and a second `@` later in the text owns the menu
 *      (replacement is computed around the caret, not the first `@`);
 *   3. typing a space closes the menu;
 *   4. a path segment (`@src/co`) keeps the `@` trigger alive;
 *   5. an e-mail address never triggers anything;
 *   6. inserting a file/dir produces `@path` / `@dir/` and the caret lands after
 *      the insertion, leaving the rest of the draft untouched;
 *   7. the command catalogue is exactly the product's commands and the
 *      fuzzy filter narrows it in a stable order.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const { applyCompletion, fileInsertion, findTrigger, fuzzyScore } = await import(
  pathToFileURL(path.join(libDir, 'composerTrigger.ts')).href
);
const { COMMANDS, commandSearchText, findCommand } = await import(
  pathToFileURL(path.join(libDir, 'composerCommands.ts')).href
);
const { t } = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

test('/ fires at the start and after whitespace, not inside a word', () => {
  assert.deepEqual(findTrigger('/', 1), { kind: 'slash', start: 0, query: '' });
  assert.deepEqual(findTrigger('hello /mo', 9), { kind: 'slash', start: 6, query: 'mo' });
  assert.deepEqual(findTrigger('hello\n/mo', 9), { kind: 'slash', start: 6, query: 'mo' });
  assert.equal(findTrigger('/mo', 0), null, 'caret before the slash: nothing to complete');
  assert.equal(findTrigger('a/b', 3), null, 'a path separator is not a command');
});

test('/ closes when a space is typed (a command is one word)', () => {
  assert.deepEqual(findTrigger('/new', 4), { kind: 'slash', start: 0, query: 'new' });
  assert.equal(findTrigger('/new ', 5), null);
  assert.equal(findTrigger('/new arg', 8), null);
});

test('@ fires at the start, after whitespace, and survives path segments', () => {
  assert.deepEqual(findTrigger('@', 1), { kind: 'at', start: 0, query: '' });
  assert.deepEqual(findTrigger('see @src/', 9), { kind: 'at', start: 4, query: 'src/' });
  assert.deepEqual(findTrigger('see @src/ma', 11), { kind: 'at', start: 4, query: 'src/ma' });
  assert.equal(findTrigger('see @src/ma ', 12), null);
});

test('a later @ owns the menu and replacement is caret-scoped', () => {
  const text = '@a.ts and @co';
  const trigger = findTrigger(text, text.length);
  assert.deepEqual(trigger, { kind: 'at', start: 10, query: 'co' });
  const next = applyCompletion(text, text.length, trigger, '@components/');
  assert.equal(next.text, '@a.ts and @components/');
  assert.equal(next.caret, next.text.length);

  // Caret in the middle of two messages: only the first token is replaced.
  const middle = '@a and @b';
  const first = findTrigger(middle, 2);
  assert.deepEqual(first, { kind: 'at', start: 0, query: 'a' });
  assert.equal(applyCompletion(middle, 2, first, '@alpha.ts').text, '@alpha.ts and @b');
});

test('e-mail addresses and plain words do not trigger', () => {
  assert.equal(findTrigger('mail me at jerry@example.com', 29), null);
  assert.deepEqual(findTrigger('50% @', 5), { kind: 'at', start: 4, query: '' });
  assert.equal(findTrigger('%', 1), null);
  assert.equal(findTrigger('a/b', 3), null);
});

test('fileInsertion: files get a space, directories keep the menu open', () => {
  assert.equal(fileInsertion('src/main.py', 'file', false), '@src/main.py');
  assert.equal(fileInsertion('src/main.py', 'file', true), '@src/main.py ');
  assert.equal(fileInsertion('src', 'dir', false), '@src/');
  assert.equal(fileInsertion('src', 'dir', true), '@src/', 'a directory never gets a space');
  // The trailing slash keeps `findTrigger` on the `@` and starts a new query.
  assert.deepEqual(findTrigger('@src/', 5), { kind: 'at', start: 0, query: 'src/' });
});

test('command catalogue is the product set and fuzzy filtering is stable', () => {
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
      'theme',
      'clear',
      'consolelog',
      'help',
    ],
  );
  assert.equal(findCommand('/model')?.id, 'model');
  assert.equal(findCommand('nope'), undefined);

  const ids = (query) =>
    COMMANDS.map((command) => ({
      command,
      score: fuzzyScore(query, commandSearchText(command, t(command.descriptionKey))),
    }))
      .filter((entry) => entry.score !== null)
      .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
      .map((entry) => entry.command.id);
  assert.equal(ids('')[0], 'new', 'empty query keeps the catalogue order');
  assert.equal(ids('mod')[0], 'model');
  assert.equal(ids('cl')[0], 'clear');
  assert.deepEqual(ids('zzz'), []);
  // Subsequence, not prefix: /trm finds /terminal.
  assert.equal(ids('trm')[0], 'terminal');

  // The localized description is part of the haystack: the theme command is
  // reachable by either its name or its Chinese/English words.
  assert.equal(ids('theme')[0], 'theme');
  assert.equal(ids('主题')[0], 'theme');
  assert.equal(ids('外观')[0], 'theme');
  assert.equal(ids('浅色')[0], 'theme');
});
