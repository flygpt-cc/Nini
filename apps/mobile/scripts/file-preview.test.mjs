#!/usr/bin/env node
/**
 * T1378 — mobile local-file link preview wiring (static pins + i18n).
 *
 *   node apps/mobile/scripts/file-preview.test.mjs
 *
 * The interaction itself needs a device, but the decisions that make the
 * preview safe and wired are pinned here:
 *   1. the modal renders every state (loading / error / unsupported / markdown /
 *      html / code) with testIDs, copy and close;
 *   2. HTML uses react-native-webview with `javaScriptEnabled={false}` and a
 *      source toggle — no script execution in preview;
 *   3. markdown preview wraps in a `null` file-link context (no recursion) and
 *      Markdown renders `file-link` tokens via the preview context while
 *      external http(s) links still go through `Linking.openURL`;
 *   4. App.tsx mounts `LocalFilePreviewProvider` around `ChatScreen`;
 *   5. the SDK exposes `GET /api/files/link-preview` with the session parameter;
 *   6. every new i18n key has both zh and en, and no hardcoded Chinese lives in
 *      the component source.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const repoSource = (relative) => readFileSync(path.join(repoRoot, relative), 'utf8');

test('1. preview modal covers loading / error / unsupported / markdown / html / code', () => {
  const modal = source('src/components/LocalFilePreview.tsx');
  for (const testId of [
    'link-preview-modal',
    'link-preview-path',
    'link-preview-copy',
    'link-preview-close',
    'link-preview-loading',
    'link-preview-error',
    'link-preview-unsupported',
    'link-preview-markdown',
    'link-preview-html',
    'link-preview-html-source',
    'link-preview-code',
    'link-preview-image',
    'link-preview-image-wrap',
    'link-preview-source-toggle',
    'link-preview-webview',
  ]) {
    assert.ok(modal.includes(testId), `missing testID ${testId}`);
  }
  assert.match(modal, /<Modal\b/);
  assert.match(modal, /copyWithToast/);
  assert.match(modal, /previewErrorKind/);
  assert.match(modal, /previewKindForPath/);
  assert.match(modal, /mobile\.filePreview\.tooLarge/);
  assert.match(modal, /mobile\.filePreview\.notFound/);
  assert.match(modal, /mobile\.filePreview\.forbidden/);
  assert.match(modal, /mobile\.filePreview\.invalid/);
});

test('2. HTML preview uses WebView with JavaScript disabled + source toggle', () => {
  const modal = source('src/components/LocalFilePreview.tsx');
  assert.match(modal, /from 'react-native-webview'/);
  assert.match(modal, /<WebView\b/);
  assert.match(modal, /javaScriptEnabled=\{false\}/);
  assert.match(modal, /domStorageEnabled=\{false\}/);
  assert.match(modal, /source=\{\{ html: text \}\}/);
  assert.match(modal, /htmlSource/);
  // No dangerouslySetInnerHTML / eval / injected script in the preview.
  assert.doesNotMatch(modal, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(modal, /injectedJavaScript/);
  assert.doesNotMatch(modal, /javaScriptEnabled=\{true\}/);
});

test('3. markdown preview disables nested file links and Markdown wires file-link tokens', () => {
  const modal = source('src/components/LocalFilePreview.tsx');
  assert.match(modal, /LocalFilePreviewContext\.Provider value=\{null\}/);
  assert.match(modal, /<Markdown text=\{text\} \/>/);

  const markdown = source('src/components/Markdown.tsx');
  assert.match(markdown, /useLocalFilePreview/);
  assert.match(markdown, /token\.type === 'file-link'/);
  assert.match(markdown, /openFile\(token\.href\)/);
  assert.match(markdown, /Linking\.openURL\(token\.href\)/);
  assert.match(markdown, /token\.href/);
});

test('4. App wraps ChatScreen in LocalFilePreviewProvider', () => {
  const app = source('App.tsx');
  assert.match(app, /import \{ LocalFilePreviewProvider \} from '\.\/src\/components\/LocalFilePreview'/);
  assert.match(app, /<LocalFilePreviewProvider sessionId=\{screen\.sessionId\}>/);
  assert.match(app, /<ChatScreen/);
});

test('5. SDK exposes fileLinkPreview on /api/files/link-preview with session', () => {
  const client = repoSource('packages/nini-sdk-ts/src/client.ts');
  assert.match(client, /fileLinkPreview\(/);
  assert.match(client, /\/api\/files\/link-preview\?/);
  assert.match(client, /query\.set\('session', options\.session\)/);
});

test('5b. T1401: image preview fetches media=true bytes and renders a data URL', () => {
  const client = repoSource('packages/nini-sdk-ts/src/client.ts');
  assert.match(client, /fileLinkMedia\(/);
  assert.match(client, /new URLSearchParams\(\{ path, media: 'true' \}\)/);
  const modal = source('src/components/LocalFilePreview.tsx');
  assert.match(modal, /api\.fileLinkMedia\(path, \{ session: sessionId \}\)/);
  assert.match(modal, /result\.encoding === 'base64'/);
  assert.match(modal, /result\.mime\.startsWith\('image\/'\)/);
  assert.match(modal, /data:\$\{media\.mime\};base64,\$\{media\.content\}/);
  assert.match(modal, /<Image\b/);
  // A daemon that ignores the flag (pre-T1401) answers JSON text — fall back
  // to the unsupported copy instead of rendering garbage.
  assert.match(modal, /setNotMedia\(true\)/);
  assert.match(modal, /const unsupported = kind === 'unsupported' \|\| notMedia;/);
});

test('6. i18n keys exist in zh + en and component has no hardcoded Chinese literals', async () => {
  const i18n = await import(pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href);
  for (const key of [
    'mobile.filePreview.title',
    'mobile.filePreview.loading',
    'mobile.filePreview.failed',
    'mobile.filePreview.tooLarge',
    'mobile.filePreview.notFound',
    'mobile.filePreview.forbidden',
    'mobile.filePreview.invalid',
    'mobile.filePreview.unsupported',
    'mobile.filePreview.noConnection',
    'mobile.filePreview.htmlNote',
    'mobile.filePreview.viewSource',
    'mobile.filePreview.viewRendered',
  ]) {
    assert.ok(i18n.MESSAGES[key]?.zh, `missing zh: ${key}`);
    assert.ok(i18n.MESSAGES[key]?.en, `missing en: ${key}`);
  }
  // Strip block/line comments and string-free check: no CJK outside comments in
  // the component (all user-visible copy goes through t()).
  const modal = source('src/components/LocalFilePreview.tsx')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(modal, /[\u4e00-\u9fff]/);
});
