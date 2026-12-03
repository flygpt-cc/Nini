#!/usr/bin/env node
/**
 * Terminal helpers regression (no device, no Metro, no Jest).
 *
 *   node apps/mobile/scripts/terminal.test.mjs
 *
 * Three pure modules back the PTY screen; the workspace `tsc` compiles them and
 * node imports the output, so the assertions see the shipped code:
 *
 *   src/terminal/ansi.ts   — strip ANSI, hold split escapes, `\r` rewrite, cap
 *   src/terminal/input.ts  — line submission (`\n`), Ctrl+C byte
 *   src/terminal/size.ts   — cols/rows estimate (100×30 default)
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-terminal-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src', 'terminal', 'ansi.ts'),
    path.join(appRoot, 'src', 'terminal', 'input.ts'),
    path.join(appRoot, 'src', 'terminal', 'size.ts'),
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

const { createTerminalBuffer, feedTerminal, stripAnsi } = await import(
  pathToFileURL(path.join(outDir, 'ansi.js')).href
);
const { CTRL_C, submitLine } = await import(pathToFileURL(path.join(outDir, 'input.js')).href);
const { DEFAULT_TERMINAL_SIZE, estimateTerminalSize } = await import(
  pathToFileURL(path.join(outDir, 'size.js')).href
);

/** Feed chunks in order and return the resulting transcript. */
function run(...chunks) {
  let buffer = createTerminalBuffer();
  for (const chunk of chunks) buffer = feedTerminal(buffer, chunk);
  return buffer.text;
}

test('stripAnsi removes CSI colour, OSC titles, charset selects and control chars', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m plain'), 'red plain');
  assert.equal(stripAnsi('\u001b[1;32mbold green\u001b[22;39m'), 'bold green');
  assert.equal(stripAnsi('\u001b]0;user@host: ~\u0007nini$ ls'), 'nini$ ls');
  assert.equal(stripAnsi('\u001b]0;title\u001b\\after'), 'after');
  assert.equal(stripAnsi('\u001b(B\u001b[mreset'), 'reset');
  // `\b` is a cursor move, not control noise: it must survive stripping.
  assert.equal(stripAnsi('bell\u0007 back\u0008space'), 'bell back\bspace');
  // Newlines and tabs survive; tabs are not control-stripped here.
  assert.equal(stripAnsi('a\nb\tc'), 'a\nb\tc');
});

test('transcript keeps text, drops colours', () => {
  // Trailing padding is not part of the transcript (see trimLineEnds).
  assert.equal(run('nini$ '), 'nini$');
  assert.equal(run('nini$ ', 'ls'), 'nini$ ls');
  assert.equal(run('\u001b[32mok\u001b[0m\n'), 'ok\n');
  assert.equal(run('line1\n', 'line2'), 'line1\nline2');
});

test('\\r rewrites the current line (prompt redraw / progress bar)', () => {
  assert.equal(run('progress 10%\rprogress 100%'), 'progress 100%');
  assert.equal(run('a\rb\rc'), 'c');
  // `\r\n` is a normal line break, not a rewrite of the previous output.
  assert.equal(run('one\r\ntwo'), 'one\ntwo');
  // Overwrite semantics: `\r` returns to column 0, so `ond` replaces `sec`.
  assert.equal(run('first\nsec\rond'), 'first\nond');
  // A shorter rewrite leaves the tail on screen, like a terminal.
  assert.equal(run('abcdef\rxy'), 'xycdef');
  assert.equal(run('first\nse\r'), 'first\nse');
  // Backspace erases the previous character (shell echo after a delete).
  assert.equal(run('i\bid'), 'id');
  // Backspace only moves the cursor; the glyph stays until something overwrites it.
  assert.equal(run('abc\b\b'), 'abc');
  assert.equal(run('abc\b\bX'), 'aXc');
});

test('trailing padding is trimmed but inner spacing is kept', () => {
  // zsh PROMPT_SP: `%` + 56 spaces + CR + space + CR, then the prompt.
  assert.equal(
    run('%' + ' '.repeat(56) + '\r \r' + '\r\u001b[0mjerry$ \u001b[K\u001b[?2004h', 'ls'),
    'jerry$ ls',
  );
  assert.equal(run('a   b\t\tc\n'), 'a   b\t\tc\n');
  assert.equal(run('col1\t\tcol2'), 'col1\t\tcol2');
});

test('a split escape sequence is held back until the next chunk', () => {
  assert.equal(run('a\u001b[3'), 'a');
  let buffer = createTerminalBuffer();
  buffer = feedTerminal(buffer, 'a\u001b[3');
  assert.equal(buffer.pending, '\u001b[3');
  buffer = feedTerminal(buffer, '2mgreen\u001b[0m');
  assert.equal(buffer.text, 'agreen');
  assert.equal(buffer.pending, '');

  // A lone ESC at the end of a read is also carried.
  assert.equal(run('x\u001b'), 'x');
});

test('buffer is capped on a line boundary', () => {
  let buffer = createTerminalBuffer(12);
  buffer = feedTerminal(buffer, 'aaaa\nbbbb\ncccc\ndddd\n');
  assert.ok(buffer.text.length <= 12);
  // Never cut a line in half: the first char after the cap is a line start.
  const kept = buffer.text.split('\n').filter(Boolean);
  assert.deepEqual(kept, ['cccc', 'dddd']);
});

test('line submission appends exactly one newline and clears the draft', () => {
  assert.deepEqual(submitLine('ls'), { payload: 'ls\n', next: '' });
  assert.deepEqual(submitLine('echo hi'), { payload: 'echo hi\n', next: '' });
  assert.deepEqual(submitLine(''), { payload: '', next: '' });
  // A trailing space is meaningful (shell argument separation) and preserved.
  assert.deepEqual(submitLine('echo '), { payload: 'echo \n', next: '' });
  assert.equal(CTRL_C, '\u0003');
});

test('cols/rows default to 100×30 and track the pane size', () => {
  assert.deepEqual(estimateTerminalSize(0, 0), DEFAULT_TERMINAL_SIZE);
  assert.deepEqual(DEFAULT_TERMINAL_SIZE, { cols: 100, rows: 30 });

  const phone = estimateTerminalSize(390, 700);
  // Floor 100: a narrower grid makes interactive shells wrap + redraw the
  // prompt, which a transcript renderer cannot replay faithfully.
  assert.ok(phone.cols >= 100 && phone.cols <= 200);
  assert.ok(phone.rows >= 10 && phone.rows <= 80);

  const wide = estimateTerminalSize(1366, 900);
  assert.ok(wide.cols > phone.cols);
  assert.ok(wide.rows >= phone.rows);
});
