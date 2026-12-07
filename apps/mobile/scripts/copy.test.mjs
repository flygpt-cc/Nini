#!/usr/bin/env node
/**
 * Copy regression: what a copy entry copies, and what it says afterwards.
 *
 *   node apps/mobile/scripts/copy.test.mjs
 *
 * All three clients copy the same thing — the block's **raw** text, trimmed, no
 * chips / timestamp / tool summary — so the rules live in one pure module
 * (`src/lib/copy.ts`) and are pinned here. The RN half (`src/lib/clipboard.ts`,
 * `src/lib/copy-actions.ts`) and the two render sites are source-asserted: node
 * has no RN renderer, and a shallow render would pass on a button that copies
 * nothing.
 *
 *   1. `copyText` returns true/false and writes exactly the trimmed body;
 *   2. `charCount` counts code points (中文 1, emoji 1, ZWJ family 5);
 *   3. a message copies its raw markdown source — never the stamp or a chip;
 *   4. a code block copies its body without the ```lang fence;
 *   5. a block with no prose renders no copy entry at all;
 *   6. the toast carries the character count, in both languages;
 *   7. a failure leaves a readable message instead of silence;
 *   8. user + assistant bodies stay `selectable`, and the bubble keeps no
 *      long-press handler (the steer chip owns 350 ms).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-copy-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// `copy.ts` imports `../i18n` (no RN), `parse.ts` imports nothing: both compile
// to CJS under the repo's package.json and run in node unchanged.
execFileSync(
  tscBin,
  [
    path.join(srcDir, 'lib', 'copy.ts'),
    path.join(srcDir, 'i18n.ts'),
    path.join(srcDir, 'markdown', 'parse.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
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

const {
  charCount,
  codeCopyText,
  copyDoneNotice,
  copyFailedNotice,
  messageCopyText,
  normalizeCopy,
  runCopy,
} = await import(pathToFileURL(path.join(outDir, 'lib', 'copy.js')).href);
const { parseMarkdown } = await import(
  pathToFileURL(path.join(outDir, 'markdown', 'parse.js')).href
);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/* --------------------------------------------------- 1. copyText true / false */

test('copyText writes the trimmed body and reports true; a throw reports false', async () => {
  const writes = [];
  assert.equal(await runCopy('  hello world \n', (value) => writes.push(value)), true);
  assert.deepEqual(writes, ['hello world']);

  // Empty / whitespace-only: nothing is written, and the caller is told so.
  assert.equal(await runCopy('   \n\t ', (value) => writes.push(value)), false);
  assert.equal(await runCopy(null, (value) => writes.push(value)), false);
  assert.deepEqual(writes, ['hello world']);

  // A synchronous throw and a rejected promise are the same "failed" answer.
  assert.equal(
    await runCopy('x', () => {
      throw new Error('native clipboard missing');
    }),
    false,
  );
  assert.equal(await runCopy('x', async () => Promise.reject(new Error('denied'))), false);
});

test('clipboard.ts is the single RN touch point and delegates to runCopy', () => {
  const clip = source('src/lib/clipboard.ts');
  assert.match(clip, /import \{ Clipboard \} from 'react-native';/);
  assert.match(clip, /Clipboard\.setString\(value\)/);
  assert.match(clip, /runCopy\(text, writeClipboard\)/);
  // The promise shape is what makes an expo-clipboard swap a one-file change.
  assert.match(clip, /export function copyText\(text: string\): Promise<boolean>/);
  assert.match(clip, /expo-clipboard/);
  // No other file in the app may reach for the deprecated API directly.
  for (const file of [
    'src/components/MessageBubble.tsx',
    'src/components/Markdown.tsx',
    'src/lib/copy-actions.ts',
  ]) {
    assert.ok(!source(file).includes('Clipboard'), `${file} must go through lib/clipboard.ts`);
  }
});

/* ------------------------------------------------------------ 2. charCount */

test('charCount counts code points: 中文 1 字, emoji 1, ZWJ family 5', () => {
  assert.equal(charCount('你好'), 2);
  assert.equal(charCount('abc'), 3);
  assert.equal(charCount('👍'), 1); // surrogate pair → still one character
  assert.equal(charCount('👍🏽'), 2); // + skin-tone modifier
  assert.equal(charCount('👨‍👩‍👧'), 5); // 3 people + 2 ZWJ, not UTF-16 units
  assert.equal(charCount('a中👍'), 3);
  // Counting happens on the trimmed body, i.e. exactly what was copied.
  assert.equal(charCount(normalizeCopy('  中文  \n')), 2);
  assert.equal(normalizeCopy('  hi  '), 'hi');
});

/* ------------------------------------------- 3. message copies the raw text */

test('an assistant message copies its markdown source, not the stamp or chips', () => {
  const body = 'Use **bold** here:\n\n```ts\nconst a = 1;\n```';
  const parts = [
    { type: 'reasoning', text: 'thinking out loud' },
    { type: 'text', text: `\n${body}\n` },
    { type: 'tool', text: 'bash — ls -la' },
    { type: 'file', text: 'notes.png' },
  ];
  const copied = messageCopyText(parts);
  assert.equal(copied, body);
  // Markdown syntax survives (this is a source copy, not a rendered copy).
  assert.ok(copied.includes('**bold**'));
  assert.ok(copied.includes('```ts'));
  // Chrome is not content: reasoning, tool summary, filename never leak in.
  assert.ok(!copied.includes('thinking out loud'));
  assert.ok(!copied.includes('ls -la'));
  assert.ok(!copied.includes('notes.png'));
  // And nothing from the bubble header: the timestamp is not part of a part.
  assert.ok(!/\d{2}:\d{2}/.test(copied));

  // A user turn is copied literally (no markdown interpretation).
  assert.equal(messageCopyText([{ type: 'text', text: '  *not bold*  ' }]), '*not bold*');

  // Several prose parts keep their order, separated by a blank line.
  assert.equal(
    messageCopyText([
      { type: 'text', text: 'one' },
      { type: 'tool', text: 'x' },
      { type: 'text', text: 'two' },
    ]),
    'one\n\ntwo',
  );
});

/* ----------------------------------------- 4. code block copies its body only */

test('a code block copies its body without the fence or the language label', () => {
  const [block] = parseMarkdown('```ts\nconst a = 1;\nconsole.log(a);\n```');
  assert.equal(block.type, 'code');
  const copied = codeCopyText(block);
  assert.equal(copied, 'const a = 1;\nconsole.log(a);');
  assert.ok(!copied.includes('ts'));
  assert.ok(!copied.includes('```'));
  // Whitespace inside the block is content and survives; only the leading /
  // trailing whitespace of the whole body is stripped (`去掉首尾空白`).
  assert.equal(
    codeCopyText(parseMarkdown('```\n  if (x) {\n    y();\n  }\n```')[0]),
    'if (x) {\n    y();\n  }',
  );
  // A block with no language copies the same way.
  assert.equal(codeCopyText({ text: '\nplain\n\n' }), 'plain');
});

/* ---------------------------------------- 5. no prose → no copy entry */

test('a block with no prose has nothing to copy, so no entry renders', () => {
  assert.equal(messageCopyText([]), null);
  assert.equal(
    messageCopyText([
      { type: 'tool', text: 'bash — ls' },
      { type: 'file', text: 'a.png' },
      { type: 'reasoning', text: 'hmm' },
    ]),
    null,
  );
  assert.equal(messageCopyText([{ type: 'text', text: '   \n ' }]), null);

  const bubble = source('src/components/MessageBubble.tsx');
  assert.match(bubble, /const copyable = messageCopyText\(message\.parts\);/);
  assert.match(bubble, /\{copyable \? \(/);
  // The button is inside the guard, never rendered unconditionally.
  const guard = bubble.slice(bubble.indexOf('{copyable ? ('));
  assert.ok(guard.indexOf('testID={`message-copy-') > 0);
});

/* -------------------------------------- 6. success toast carries the count */

test('the success toast carries the character count in both languages', () => {
  setLang('zh');
  assert.equal(copyDoneNotice(5), '已复制 · 5 字');
  assert.equal(t('copy.done', { count: 128 }), '已复制 · 128 字');
  setLang('en');
  assert.equal(copyDoneNotice(5), 'Copied · 5 chars');
  assert.equal(t('copy.done', { count: 128 }), 'Copied · 128 chars');
  setLang('zh');

  // The count is a placeholder, never concatenated by the caller.
  assert.ok(MESSAGES['copy.done'].zh.includes('{count}'));
  assert.ok(MESSAGES['copy.done'].en.includes('{count}'));
  // And the action uses the same body it counted.
  assert.match(source('src/lib/copy-actions.ts'), /copyDoneNotice\(charCount\(body\)\)/);
});

/* --------------------------------------------- 7. failure stays readable */

test('a failure leaves a readable message instead of silence', () => {
  setLang('zh');
  const zh = copyFailedNotice();
  assert.equal(zh, '复制失败，请再试一次');
  assert.ok(zh.includes('失败'));
  assert.ok(!/[{}]/.test(zh), 'no unresolved placeholder may reach the user');

  setLang('en');
  const en = copyFailedNotice();
  assert.equal(en, 'Copy failed — please try again');
  assert.match(en, /copy failed/i);
  assert.ok(!/[{}]/.test(en));
  setLang('zh');

  // The failure branch shows it — a copy that fails must not look like a no-op.
  const actions = source('src/lib/copy-actions.ts');
  assert.match(
    actions,
    /showToast\(ok \? copyDoneNotice\(charCount\(body\)\) : copyFailedNotice\(\)\)/,
  );
  assert.match(source('src/lib/toast.ts'), /export function showToast/);
});

/* ------------------------------ 8. selectable bodies, no bubble long-press */

test('user and assistant bodies stay selectable; the bubble adds no long-press', () => {
  const part = source('src/components/PartRow.tsx');
  // Literal (user) branch is selectable …
  assert.match(part, /<Text style=\{styles\.text\} selectable>/);
  // … and the reasoning body is selectable too, but no longer inside the row:
  // design §6.3 (second pass) moved it to the fixed pane / full-text sheet so
  // the transcript can never re-flow. The sheet keeps `selectable`.
  assert.doesNotMatch(part, /reasoningText/);
  assert.match(
    source('src/components/ReasoningSheet.tsx'),
    /<Text style=\{styles\.text\} selectable>/,
  );

  const md = source('src/components/Markdown.tsx');
  // Every prose block reachable from a reply: paragraph, heading, list, quote,
  // table cell, code body.
  assert.equal(
    md.match(/selectable/g).length >= 7,
    true,
    'every markdown block must be selectable',
  );
  assert.match(md, /<Text style=\{\[style, styles\.headingText\]\} selectable>/);
  assert.match(md, /<Text style=\{styles\.itemText\} selectable>/);
  assert.match(md, /<Text style=\{styles\.quoteText\} selectable>/);
  assert.match(md, /<Text style=\{styles\.codeText\} selectable>/);

  // The bubble itself never takes a long-press: it would fight native selection
  // and the steer chip's 350 ms handler. The one `onLongPress` in the file is
  // the chip row's, passed straight through.
  const bubble = source('src/components/MessageBubble.tsx');
  assert.equal(bubble.match(/onLongPress/g).length, 1, 'only the chip row keeps a long-press');
  assert.ok(!/onLongPress=\{\(\) => /.test(bubble), 'no bubble-level long-press handler');
  assert.match(bubble, /onLongPress=\{onSteerLongPress\}/);
  assert.match(source('src/components/SteerChip.tsx'), /delayLongPress=\{350\}/);

  // Code copy button is a tap target, and it sits in the code block's bar.
  assert.match(md, /testID="code-copy"/);
  assert.match(md, /copyWithToast\(codeCopyText\(block\)\)/);
});
