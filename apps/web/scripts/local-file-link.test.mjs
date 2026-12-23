#!/usr/bin/env node
/**
 * T1378 — local file links in chat markdown (no browser, no bundler).
 *
 *   node apps/web/scripts/local-file-link.test.mjs
 *
 * Pins:
 *   1. link classification: `file:///abs`, `/abs`, `~/…`, relative file paths
 *      are local files; http(s)/mailto/javascript/data, in-app routes and
 *      ordinary relative URLs stay untouched;
 *   2. inline-code paths and bare prose paths (the user's example
 *      `/Users/jerry/skill-workstation/docs/pac/20261223-ASC生态全景调研.md`);
 *   3. preview kind by extension (markdown / html / code / text / unsupported)
 *      and transport error → copy key mapping;
 *   4. `GET /api/files/link-preview` URL + session wiring;
 *   5. static safety pins: the HTML preview is a `sandbox=""` iframe with
 *      `srcDoc`, preview markdown disables nested file links, and the app
 *      layout mounts the provider.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const build = await compileForNode(
  [path.join(SRC, 'lib', 'localFileLink.ts'), path.join(SRC, 'lib', 'sessionPath.ts')],
  'nini-local-file-link-',
);
const link = await build.load('localFileLink.js');
const sessionPath = await build.load('sessionPath.js');
test.after(() => build.cleanup());

const EXAMPLE = '/Users/jerry/skill-workstation/docs/pac/20261223-ASC生态全景调研.md';

/* ------------------------------------------------------- 1. link targets */

test('1. localFileTarget: file://, absolute, ~/ and relative files', () => {
  assert.equal(link.localFileTarget(`file://${EXAMPLE}`), EXAMPLE);
  assert.equal(link.localFileTarget('file:///tmp/a%20b.md'), '/tmp/a b.md');
  assert.equal(link.localFileTarget(EXAMPLE), EXAMPLE);
  assert.equal(link.localFileTarget('~/notes/today.md'), '~/notes/today.md');
  assert.equal(link.localFileTarget('./docs/guide.md'), './docs/guide.md');
  assert.equal(link.localFileTarget('../src/main.py'), '../src/main.py');
  assert.equal(link.localFileTarget('docs/chapter.html'), 'docs/chapter.html');
  assert.equal(link.localFileTarget('script.sh'), 'script.sh');
  assert.equal(link.localFileTarget('/tmp/x.md#L10'), '/tmp/x.md');
});

test('2. external URLs, app routes and ordinary relative URLs are not files', () => {
  for (const href of [
    'https://example.com/x.md',
    'http://127.0.0.1:4096/a?b=1',
    'mailto:a@b.c',
    'javascript:alert(1)',
    'data:text/plain,hi',
    'tel:+123',
    '#section',
    '//cdn.example.com/x.js',
    '/api/pty',
    '/api/files/content',
    '/sessions/1',
    '/docs/getting-started',
    'docs/page',
    'example.com',
    'foo',
    '',
    null,
    undefined,
  ]) {
    assert.equal(link.localFileTarget(href), null, String(href));
  }
});

test('3. inline code needs a strong file signal; bare foo.md stays code text', () => {
  assert.equal(link.localFileTargetFromCode(EXAMPLE), EXAMPLE);
  assert.equal(link.localFileTargetFromCode('file:///tmp/x.html'), '/tmp/x.html');
  assert.equal(link.localFileTargetFromCode('~/a/b.ts'), '~/a/b.ts');
  assert.equal(link.localFileTargetFromCode('./src/app.tsx'), './src/app.tsx');
  assert.equal(link.localFileTargetFromCode('foo.md'), null);
  assert.equal(link.localFileTargetFromCode('npm run dev'), null);
  assert.equal(link.localFileTargetFromCode('/api/sessions'), null);
});

test('4. bare paths in prose (Chinese text, punctuation, URLs excluded)', () => {
  const text = `请查看 ${EXAMPLE}，然后看 ~/notes/a.md。`;
  const found = link.findBareLocalPaths(text);
  assert.deepEqual(
    found.map((part) => ({ text: part.text, path: part.path })),
    [
      { text: EXAMPLE, path: EXAMPLE },
      { text: '~/notes/a.md', path: '~/notes/a.md' },
    ],
  );
  // The offsets really index the original string.
  assert.equal(
    found.every((part) => text.slice(part.start, part.end) === part.text),
    true,
  );

  assert.deepEqual(
    link.findBareLocalPaths('see https://example.com/Users/foo/x.md now').map((p) => p.text),
    [],
  );
  assert.deepEqual(
    link.findBareLocalPaths('open (/tmp/x.py) and file:///Users/a/b.json').map((p) => p.path),
    ['/tmp/x.py', '/Users/a/b.json'],
  );
  assert.deepEqual(link.findBareLocalPaths('no paths here'), []);
});

/* ------------------------------------------------------ 2. preview kinds */

test('5. previewKindForPath maps extensions to renderers', () => {
  assert.equal(link.previewKindForPath(EXAMPLE), 'markdown');
  assert.equal(link.previewKindForPath('/a/b/x.markdown'), 'markdown');
  assert.equal(link.previewKindForPath('/a/b/index.HTML'), 'html');
  assert.equal(link.previewKindForPath('/a/b/run.py'), 'code');
  assert.equal(link.previewKindForPath('/a/b/app.tsx'), 'code');
  assert.equal(link.previewKindForPath('/a/b/config.json'), 'code');
  assert.equal(link.previewKindForPath('/a/b/compose.yml'), 'code');
  assert.equal(link.previewKindForPath('/a/b/deploy.sh'), 'code');
  assert.equal(link.previewKindForPath('/a/b/README'), 'text');
  assert.equal(link.previewKindForPath('/a/b/photo.png'), 'unsupported');
  assert.equal(link.previewKindForPath('/a/b/report.pdf'), 'unsupported');
  assert.equal(link.previewKindForPath('/a/b/archive.zip'), 'unsupported');
});

test('6. previewErrorKind maps status/code to readable copy keys', () => {
  assert.equal(link.previewErrorKind({ status: 413 }), 'tooLarge');
  assert.equal(link.previewErrorKind({ code: 'file_too_large' }), 'tooLarge');
  assert.equal(link.previewErrorKind({ status: 404 }), 'notFound');
  assert.equal(link.previewErrorKind({ status: 403, code: 'path_escape' }), 'forbidden');
  assert.equal(link.previewErrorKind({ status: 422 }), 'invalid');
  assert.equal(link.previewErrorKind(new Error('boom')), 'failed');
});

/* --------------------------------------------------- 3. request wiring */

test('7. fileLinkPreviewUrl + fetchLinkPreview use /api/files/link-preview', async () => {
  const url = sessionPath.fileLinkPreviewUrl({ path: EXAMPLE, session: 'ses_1' });
  assert.equal(
    url,
    `/api/files/link-preview?path=${encodeURIComponent(EXAMPLE)}&session=ses_1`,
  );

  const calls = [];
  const client = {
    transport: {
      request(method, requestUrl, body, options) {
        calls.push({ method, requestUrl, body, options });
        return Promise.resolve({ path: EXAMPLE, content: '# hi\n', hash: 'h', size: 5 });
      },
    },
  };
  const result = await sessionPath.fetchLinkPreview(client, {
    path: EXAMPLE,
    session: 'ses_1',
  });
  assert.equal(result.content, '# hi\n');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].requestUrl, url);
});

/* ------------------------------------------------------ 4. static pins */

test('8. HTML preview is sandboxed (no scripts) and markdown preview disables recursion', () => {
  const dialog = read('components/LinkPreviewDialog.tsx');
  assert.match(dialog, /sandbox=""/, 'iframe must be sandbox="" (no scripts/same-origin)');
  assert.match(dialog, /srcDoc=\{text\}/);
  assert.match(dialog, /data-testid="link-preview-html-frame"/);
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /event\.key === 'Escape'/);
  assert.match(dialog, /data-testid="link-preview-code"/);
  assert.match(dialog, /data-testid="link-preview-unsupported"/);
  assert.match(dialog, /data-testid="link-preview-error"/);
  assert.match(dialog, /disableFileLinks/);
  assert.doesNotMatch(dialog, /dangerouslySetInnerHTML/);
  // No javascript: URL or allow-scripts anywhere in the preview surface.
  assert.doesNotMatch(dialog, /allow-scripts/);
});

test('9. Markdown clickable local links and provider wiring', () => {
  const markdown = read('components/Markdown.tsx');
  assert.match(markdown, /data-file-link=\{target\}/);
  assert.match(markdown, /data-file-link=\{part\.path\}/);
  assert.match(markdown, /localFileTargetFromCode/);
  assert.match(markdown, /findBareLocalPaths/);
  assert.match(markdown, /disableFileLinks/);

  const layout = read('components/AppLayout.tsx');
  assert.match(layout, /LocalFileLinkProvider/);
  assert.match(layout, /<LocalFileLinkProvider>/);
});

test('10. i18n keys exist in both zh and en', async () => {
  const i18n = await import('../src/lib/i18n.ts');
  for (const key of [
    'file.linkPreview.title',
    'file.linkPreview.loading',
    'file.linkPreview.failed',
    'file.linkPreview.tooLarge',
    'file.linkPreview.notFound',
    'file.linkPreview.forbidden',
    'file.linkPreview.invalid',
    'file.linkPreview.unsupported',
    'file.linkPreview.htmlNote',
    'file.linkPreview.viewSource',
    'file.linkPreview.viewRendered',
  ]) {
    assert.ok(i18n.MESSAGES[key]?.zh, `missing zh: ${key}`);
    assert.ok(i18n.MESSAGES[key]?.en, `missing en: ${key}`);
  }
});
