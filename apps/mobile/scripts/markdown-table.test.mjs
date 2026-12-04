#!/usr/bin/env node
/**
 * GFM table regression for the mobile markdown parser (no device, no Metro).
 *
 *   node apps/mobile/scripts/markdown-table.test.mjs
 *
 * `src/markdown/parse.ts` has no imports, so the workspace `tsc` compiles it to a
 * temp dir and node imports the exact code the app ships. Pinned here:
 *
 *   1. header + delimiter + body rows → `{ type: 'table', header, align, rows }`;
 *   2. `:--` / `:-:` / `--:` / `---` map to left / center / right / null;
 *   3. ragged rows: short rows pad with an empty cell, long rows are truncated;
 *   4. `\|` and a `|` inside a code span stay in one cell;
 *   5. a table never eats the paragraph before or after it;
 *   6. a header row without a delimiter row is still a paragraph.
 *
 * Cells are inline-parsed at parse time, so assertions compare token arrays.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-table-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src', 'markdown', 'parse.ts'),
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

const { parseMarkdown } = await import(pathToFileURL(path.join(outDir, 'parse.js')).href);

/** `text` → the token array `parseInline` would produce for it. */
const t = (text) => [{ type: 'text', text }];
/** An empty cell: `parseInline('')` yields no runs. */
const empty = [];
/** One row of plain cells. */
const row = (...cells) => cells.map((cell) => (cell === '' ? empty : t(cell)));

test('basic two-column table: header, align, rows', () => {
  const blocks = parseMarkdown('| Name | Value |\n| --- | --- |\n| a | 1 |\n| b | 2 |');
  assert.equal(blocks.length, 1);
  const [table] = blocks;
  assert.equal(table.type, 'table');
  assert.deepEqual(table.header, [t('Name'), t('Value')]);
  assert.deepEqual(table.align, [null, null]);
  assert.deepEqual(table.rows, [row('a', '1'), row('b', '2')]);
});

test('alignment markers: left, center, right, none', () => {
  const blocks = parseMarkdown(
    ['| L | C | R | N |', '| :-- | :-: | --: | --- |', '| 1 | 2 | 3 | 4 |'].join('\n'),
  );
  assert.equal(blocks[0].type, 'table');
  assert.deepEqual(blocks[0].align, ['left', 'center', 'right', null]);
  assert.equal(blocks[0].header.length, 4);
  assert.deepEqual(blocks[0].rows, [row('1', '2', '3', '4')]);

  // Delimiter cells tolerate surrounding spaces and a single dash.
  const spaced = parseMarkdown('| a |\n| :-: |');
  assert.deepEqual(spaced[0].align, ['center']);
  assert.deepEqual(spaced[0].rows, []);
});

test('ragged rows: short rows pad, long rows truncate to the header width', () => {
  const blocks = parseMarkdown(
    ['| a | b | c |', '| - | - | - |', '| 1 |', '| 1 | 2 | 3 | 4 | 5 |', '| | 2 | |'].join('\n'),
  );
  const [table] = blocks;
  assert.equal(table.header.length, 3);
  assert.deepEqual(table.rows, [row('1', '', ''), row('1', '2', '3'), row('', '2', '')]);
  // Every row has exactly one cell per column.
  for (const r of table.rows) assert.equal(r.length, 3);
});

test('escaped pipe and a pipe inside a code span stay in one cell', () => {
  const blocks = parseMarkdown(
    ['| expr | note |', '| --- | --- |', '| a \\| b | `x|y` |'].join('\n'),
  );
  const [table] = blocks;
  assert.deepEqual(table.rows, [[t('a | b'), [{ type: 'code', text: 'x|y' }]]]);

  // Inline markup inside a cell is parsed too.
  const styled = parseMarkdown('| k | v |\n| - | - |\n| **bold** | `1,234` |');
  assert.deepEqual(styled[0].rows, [
    [[{ type: 'strong', text: 'bold' }], [{ type: 'code', text: '1,234' }]],
  ]);
});

test('paragraphs before and after a table are kept', () => {
  const blocks = parseMarkdown(
    ['Here is the result:', '', '| a | b |', '| - | - |', '| 1 | 2 |', '', 'Done.'].join('\n'),
  );
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['paragraph', 'table', 'paragraph'],
  );
  assert.equal(blocks[0].text, 'Here is the result:');
  assert.equal(blocks[2].text, 'Done.');

  // GFM also lets the table begin straight after a paragraph line (no blank).
  const tight = parseMarkdown('Totals:\n| a | b |\n| - | - |\n| 1 | 2 |');
  assert.deepEqual(
    tight.map((block) => block.type),
    ['paragraph', 'table'],
  );
  assert.equal(tight[0].text, 'Totals:');
  assert.deepEqual(tight[1].rows, [row('1', '2')]);
});

test('a header row without a delimiter row is still a paragraph', () => {
  assert.deepEqual(parseMarkdown('| a | b |'), [{ type: 'paragraph', text: '| a | b |' }]);

  // Width mismatch: not a table (cmark-gfm requires the same cell count).
  assert.deepEqual(parseMarkdown('| a | b |\n| --- |'), [
    { type: 'paragraph', text: '| a | b |\n| --- |' },
  ]);

  // A delimiter-looking row must not hijack `---`: a `---` line has no pipe, so
  // it never becomes a delimiter row. `---` after a blank line is still a divider;
  // directly under text it stays paragraph text, exactly as before this change.
  assert.deepEqual(parseMarkdown('text\n\n---'), [
    { type: 'paragraph', text: 'text' },
    { type: 'divider' },
  ]);
  assert.deepEqual(parseMarkdown('text\n---'), [{ type: 'paragraph', text: 'text\n---' }]);

  // A new block (heading / quote / list) ends the table even if it has a pipe.
  const heading = parseMarkdown('| a |\n| - |\n| 1 |\n## a | b');
  assert.deepEqual(
    heading.map((block) => block.type),
    ['table', 'heading'],
  );
  assert.equal(heading[1].text, 'a | b');

  // Body stops at the first line without a pipe (never eats following prose).
  const blocks = parseMarkdown('| a |\n| - |\n| 1 |\nplain line');
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['table', 'paragraph'],
  );
  assert.equal(blocks[1].text, 'plain line');
});

test('a streaming half-table degrades to a paragraph, then becomes a table', () => {
  const partial = parseMarkdown('| a | b |\n| --');
  assert.deepEqual(
    partial.map((block) => block.type),
    ['paragraph'],
  );
  const complete = parseMarkdown('| a | b |\n| -- | -- |');
  assert.deepEqual(
    complete.map((block) => block.type),
    ['table'],
  );
  assert.deepEqual(complete[0].rows, []);
});

test('existing block behaviour is unchanged next to a table', () => {
  const blocks = parseMarkdown(
    [
      '## Result',
      '',
      '| step | ms |',
      '| :-- | --: |',
      '| parse | 12 |',
      '',
      '- `parse.ts`',
      '',
      '```ts',
      'const a = 1;',
      '```',
    ].join('\n'),
  );
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['heading', 'table', 'list', 'code'],
  );
  assert.deepEqual(blocks[1].align, ['left', 'right']);
});
