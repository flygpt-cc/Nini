#!/usr/bin/env node
/**
 * Markdown parser regression (no device, no Metro, no parser dependency).
 *
 *   node apps/mobile/scripts/markdown.test.mjs
 *
 * `src/markdown/parse.ts` has no imports, so the workspace `tsc` compiles it to
 * a temp dir and node imports the exact code the app ships. Pinned here:
 *
 *   1. ATX headings 1–3 (and only 1–3);
 *   2. unordered + ordered lists, nesting from indentation, start numbers;
 *   3. fenced code blocks with a language, and the streaming case (`closed: false`);
 *   4. inline code / bold / italic / strikethrough;
 *   5. links: http(s) stays a `link` token, local file links become `file-link`
 *      tokens, and everything else (mailto, javascript, plain relative URLs)
 *      stays text;
 *   6. quotes, paragraphs with kept newlines, and `---` dividers;
 *   7. T1378: local file targets (file://, /abs, ~/, relative), bare paths,
 *      inline-code paths, preview kinds and error mapping.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-markdown-'));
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

const {
  parseMarkdown,
  parseInline,
  isExternalHref,
  localFileTarget,
  localFileTargetFromCode,
  isLocalFileHref,
  previewKindForPath,
  previewErrorKind,
  findBareLocalPaths,
} = await import(pathToFileURL(path.join(outDir, 'parse.js')).href);

test('ATX headings 1–3, not 4+', () => {
  assert.deepEqual(parseMarkdown('# Title'), [{ type: 'heading', level: 1, text: 'Title' }]);
  assert.deepEqual(parseMarkdown('## Sub'), [{ type: 'heading', level: 2, text: 'Sub' }]);
  assert.deepEqual(parseMarkdown('### Fine'), [{ type: 'heading', level: 3, text: 'Fine' }]);
  assert.deepEqual(parseMarkdown('#### Not a heading'), [
    { type: 'paragraph', text: '#### Not a heading' },
  ]);
  assert.equal(parseMarkdown('#tag').length, 1);
  assert.equal(parseMarkdown('#tag')[0].type, 'paragraph');
  // Trailing hashes are dropped, like CommonMark.
  assert.deepEqual(parseMarkdown('## Closed ##'), [{ type: 'heading', level: 2, text: 'Closed' }]);
});

test('unordered list with nesting from indentation', () => {
  const blocks = parseMarkdown('- one\n- two\n  - nested\n    - deeper');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'list');
  assert.equal(blocks[0].ordered, false);
  assert.deepEqual(blocks[0].items, [
    { text: 'one', depth: 0 },
    { text: 'two', depth: 0 },
    { text: 'nested', depth: 1 },
    { text: 'deeper', depth: 2 },
  ]);
});

test('ordered list keeps its start number and stays separate from bullets', () => {
  const blocks = parseMarkdown('3. third\n4. fourth');
  assert.equal(blocks[0].type, 'list');
  assert.equal(blocks[0].ordered, true);
  assert.equal(blocks[0].start, 3);
  assert.deepEqual(
    blocks[0].items.map((item) => item.text),
    ['third', 'fourth'],
  );

  const mixed = parseMarkdown('- bullet\n1. number');
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0].type, 'list');
  assert.equal(mixed[0].ordered, false);
  assert.equal(mixed[1].ordered, true);
});

test('fenced code: language, body, and the streaming (unclosed) case', () => {
  const closed = parseMarkdown('```ts\nconst a = 1;\n```\nafter');
  assert.equal(closed[0].type, 'code');
  assert.equal(closed[0].lang, 'ts');
  assert.equal(closed[0].fence, '```');
  assert.equal(closed[0].text, 'const a = 1;');
  assert.equal(closed[0].closed, true);
  assert.deepEqual(closed[1], { type: 'paragraph', text: 'after' });

  // While streaming the closing fence has not arrived: keep it as code with
  // closed:false so the renderer shows plain text, then colours it on close.
  const open = parseMarkdown('```py\nprint(1)');
  assert.equal(open.length, 1);
  assert.equal(open[0].type, 'code');
  assert.equal(open[0].lang, 'py');
  assert.equal(open[0].text, 'print(1)');
  assert.equal(open[0].closed, false);

  // A fence inside the body does not close a longer fence.
  const long = parseMarkdown('````\n```\ncode\n````');
  assert.equal(long[0].closed, true);
  assert.equal(long[0].text, '```\ncode');
});

test('inline code, bold, italic, strikethrough', () => {
  assert.deepEqual(parseInline('use `npm run dev` now'), [
    { type: 'text', text: 'use ' },
    { type: 'code', text: 'npm run dev' },
    { type: 'text', text: ' now' },
  ]);
  assert.deepEqual(parseInline('**bold** and *it* and ~~gone~~'), [
    { type: 'strong', text: 'bold' },
    { type: 'text', text: ' and ' },
    { type: 'em', text: 'it' },
    { type: 'text', text: ' and ' },
    { type: 'del', text: 'gone' },
  ]);
  // Unmatched openers survive as text (streaming safety).
  assert.deepEqual(parseInline('**half'), [{ type: 'text', text: '**half' }]);
  assert.deepEqual(parseInline('a `b'), [{ type: 'text', text: 'a `b' }]);
  // snake_case must not become emphasis.
  assert.deepEqual(parseInline('snake_case_name'), [{ type: 'text', text: 'snake_case_name' }]);
  // Escapes are literal.
  assert.deepEqual(parseInline('\\*not italic\\*'), [{ type: 'text', text: '*not italic*' }]);
});

test('links: https is a link, local files become file-link, others stay text', () => {
  assert.deepEqual(parseInline('[docs](https://nini.dev/x)'), [
    { type: 'link', text: 'docs', href: 'https://nini.dev/x' },
  ]);
  assert.deepEqual(parseInline('[site](http://127.0.0.1:4096/a?b=1)'), [
    { type: 'link', text: 'site', href: 'http://127.0.0.1:4096/a?b=1' },
  ]);

  const mailto = parseInline('[mail](mailto:a@b.c)');
  assert.deepEqual(mailto, [{ type: 'text', text: 'mail' }]);
  const relativeFile = parseInline('see [the file](./docs/x.md)');
  assert.deepEqual(relativeFile, [
    { type: 'text', text: 'see ' },
    { type: 'file-link', text: 'the file', href: './docs/x.md' },
  ]);
  assert.deepEqual(parseInline('[page](docs/guide)'), [
    { type: 'text', text: 'page' },
  ]);
  assert.equal(isExternalHref('https://a.b'), true);
  assert.equal(isExternalHref('/api/pty'), false);
  assert.equal(isLocalFileHref('https://a.b/c.md'), false);
  assert.equal(isLocalFileHref('/Users/jerry/x.md'), true);
  // No token ever carries a javascript: href.
  assert.ok(parseInline('[x](javascript:alert(1))').every((token) => token.type !== 'link'));
});

test('T1378: local file links (file://, absolute, ~/, relative) become file-link tokens', () => {
  const example = '/Users/jerry/skill-workstation/docs/pac/20261223-ASC生态全景调研.md';
  assert.deepEqual(parseInline(`[report](file://${example})`), [
    { type: 'file-link', text: 'report', href: example },
  ]);
  assert.deepEqual(parseInline(`[report](${example})`), [
    { type: 'file-link', text: 'report', href: example },
  ]);
  assert.deepEqual(parseInline('[notes](~/notes/today.md)'), [
    { type: 'file-link', text: 'notes', href: '~/notes/today.md' },
  ]);
  assert.deepEqual(parseInline('[code](/tmp/a.py)'), [
    { type: 'file-link', text: 'code', href: '/tmp/a.py' },
  ]);
  assert.equal(localFileTarget('https://example.com/x.md'), null);
  assert.equal(localFileTarget('/api/files/content'), null);
  assert.equal(localFileTarget('docs/page'), null);
  assert.equal(localFileTarget('example.com'), null);
  assert.equal(localFileTarget('file:///tmp/a%20b.md'), '/tmp/a b.md');
});

test('T1378: bare prose paths and inline-code paths are clickable', () => {
  const example = '/Users/jerry/skill-workstation/docs/pac/20261223-ASC生态全景调研.md';
  assert.deepEqual(parseInline(`请查看 ${example}`), [
    { type: 'text', text: '请查看 ' },
    { type: 'file-link', text: example, href: example },
  ]);
  assert.deepEqual(parseInline('看 ~/notes/a.md。'), [
    { type: 'text', text: '看 ' },
    { type: 'file-link', text: '~/notes/a.md', href: '~/notes/a.md' },
    { type: 'text', text: '。' },
  ]);
  // URLs never turn into local links.
  assert.deepEqual(parseInline('https://example.com/Users/a/b.md'), [
    { type: 'text', text: 'https://example.com/Users/a/b.md' },
  ]);
  assert.deepEqual(parseInline(`\`${example}\``), [
    { type: 'code', text: example, href: example },
  ]);
  assert.deepEqual(parseInline('`foo.md`'), [{ type: 'code', text: 'foo.md' }]);
  assert.equal(localFileTargetFromCode('npm run dev'), null);
  assert.deepEqual(
    findBareLocalPaths(`查看 ${example}，再看 /tmp/x.py。`).map((part) => part.path),
    [example, '/tmp/x.py'],
  );
});

test('T1378: preview kinds and error mapping', () => {
  assert.equal(previewKindForPath('/a/b/x.md'), 'markdown');
  assert.equal(previewKindForPath('/a/b/index.html'), 'html');
  assert.equal(previewKindForPath('/a/b/run.sh'), 'code');
  assert.equal(previewKindForPath('/a/b/data.json'), 'code');
  assert.equal(previewKindForPath('/a/b/README'), 'text');
  // T1401: images render (png/jpg/gif/webp/bmp/avif/ico); svg stays text,
  // tif/heic stay unsupported.
  assert.equal(previewKindForPath('/a/b/a.png'), 'image');
  assert.equal(previewKindForPath('/a/b/photo.JPG'), 'image');
  assert.equal(previewKindForPath('/a/b/anim.gif'), 'image');
  assert.equal(previewKindForPath('/a/b/pic.svg'), 'code');
  assert.equal(previewKindForPath('/a/b/raw.heic'), 'unsupported');
  assert.equal(previewKindForPath('/a/b/scan.tiff'), 'unsupported');
  assert.equal(previewKindForPath('/a/b/a.pdf'), 'unsupported');
  assert.equal(previewErrorKind({ status: 413 }), 'tooLarge');
  assert.equal(previewErrorKind({ code: 'file_too_large' }), 'tooLarge');
  assert.equal(previewErrorKind({ status: 404 }), 'notFound');
  assert.equal(previewErrorKind({ status: 403, code: 'path_escape' }), 'forbidden');
  assert.equal(previewErrorKind({ status: 422 }), 'invalid');
  assert.equal(previewErrorKind(new Error('x')), 'failed');
});

test('quotes, paragraphs with kept newlines, dividers', () => {
  assert.deepEqual(parseMarkdown('> quoted\n> second'), [
    { type: 'quote', text: 'quoted\nsecond' },
  ]);
  assert.deepEqual(parseMarkdown('line one\nline two'), [
    { type: 'paragraph', text: 'line one\nline two' },
  ]);
  assert.deepEqual(parseMarkdown('a\n\nb'), [
    { type: 'paragraph', text: 'a' },
    { type: 'paragraph', text: 'b' },
  ]);
  assert.deepEqual(parseMarkdown('---'), [{ type: 'divider' }]);
});

test('a realistic reply parses block by block', () => {
  const blocks = parseMarkdown(
    [
      '## Summary',
      '',
      'Here is what changed:',
      '',
      '- `packages/foo.py`',
      '- **callers** updated',
      '',
      '```python',
      'print("hi")',
      '```',
      '',
      '> note: run the tests',
      '',
      '[PR](https://example.com/pr/1)',
    ].join('\n'),
  );
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['heading', 'paragraph', 'list', 'code', 'quote', 'paragraph'],
  );
  assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].lang, 'python');
  assert.equal(blocks[3].closed, true);
});
