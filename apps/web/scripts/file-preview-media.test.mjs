#!/usr/bin/env node
/**
 * 文件树点开图片 / 视频 → 居中弹窗真的画出什么（SSR，无浏览器）。
 *
 *   node apps/web/scripts/file-preview-media.test.mjs
 *
 * 用户要求（2026-12-24）：「支持图片和视频预览」。两层各钉一半：
 *
 *   1. `previewMediaKind` / `previewMediaArtifact`：按扩展名认（大小写无关），
 *      认不出来返回 `null`（仍走文本预览），`size` 只做取整，不编数；
 *   2. `FilePreviewDialog`：给了 `media` 就画 `<img>` / `<video controls>`，
 *      没有行数 / 复制 / 编辑 / `<pre>`；`caps` / `origin` 不足时是
 *      `previewBlockReason` 的四类降级（一条播放器都不挂），文本预览的老行为不变。
 *
 * 弹窗自己不读 store（`caps` / `origin` 由 `FilePanel` 传），所以这里只把
 * `CopyButton` 要的 `store/useStore` 换成一个空壳，其余全是真组件。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');

const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-file-preview-media-'));
const buildDir = path.join(outDir, 'build');
writeFileSync(path.join(outDir, 'package.json'), '{"type":"commonjs"}\n');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

// 弹窗自己不读 store（`caps` / `origin` 由 `FilePanel` 传）；只有 `CopyButton`
// 拉进真 `store/useStore`（连带 `@nini/sdk-ts` / `@nini/client-data`）。所以走
// 一个带 `WORKSPACE_PATHS` 的 tsconfig project，而不是裸 `tsc <文件>` 参数：
// 裸参数的 emit 保留裸 specifier，node 会 MODULE_NOT_FOUND
// （workspace-paths.test.mjs 盯着这条）。
const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        jsx: 'react-jsx',
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: WORKSPACE_PATHS,
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/components/FilePreviewDialog.tsx'),
        // Ambient shim for the untyped `diff` package (same file the app uses).
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const emitted = path.join(buildDir, 'apps/web/src');

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { createElement: h } = React;

// `CopyButton` 拉进真 `store/useStore`，它在 import 时读 `localStorage`（上次选的
// 项目）。Node 没有可用的 localStorage webstorage，给一个内存壳，警告也就没了。
const storage = new Map();
const fakeStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};
globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };

const load = (name) => import(pathToFileURL(path.join(emitted, name)).href);
const { FilePreviewDialog } = await load('components/FilePreviewDialog.js');
const { previewMediaArtifact, previewMediaKind } = await load('lib/media.js');
const { setLang } = await load('lib/i18n.js');
const { mediaTokenSession } = await load('lib/useMediaSrc.js');

test.after(() => rmSync(outDir, { recursive: true, force: true }));

setLang('zh');

const CAPS = { canPreview: true, canGenerate: false };
const ORIGIN = { mode: 'direct', baseUrl: 'http://box.local', token: 'bearer-1' };

function seedToken(prefix, token = 'mt-shots') {
  mediaTokenSession.absorb({ prefix, token, expiresAt: Date.now() + 300_000 }, Date.now());
}

function render(props) {
  return renderToStaticMarkup(
    h(FilePreviewDialog, {
      path: 'shots/cat.png',
      text: '',
      loading: false,
      error: null,
      onClose: () => {},
      ...props,
    }),
  );
}

const noop = () => {};

/* ------------------------------------------------------------ 扩展名识别 */

test('previewMediaKind：按扩展名认图片 / 视频，大小写无关', () => {
  assert.equal(previewMediaKind('shots/cat.png'), 'image');
  assert.equal(previewMediaKind('shots/cat.JPG'), 'image');
  assert.equal(previewMediaKind('shots/cat.jpeg'), 'image');
  assert.equal(previewMediaKind('shots/cat.webp'), 'image');
  assert.equal(previewMediaKind('shots/cat.gif'), 'image');
  assert.equal(previewMediaKind('shots/cat.avif'), 'image');
  assert.equal(previewMediaKind('clips/demo.mp4'), 'video');
  assert.equal(previewMediaKind('clips/demo.MP4'), 'video');
  assert.equal(previewMediaKind('clips/demo.m4v'), 'video');
  assert.equal(previewMediaKind('clips/demo.webm'), 'video');
  assert.equal(previewMediaKind('clips/demo.mov'), 'video');
});

test('previewMediaKind：认不出来的仍走文本预览（含 svg / 无扩展名 / 只以点开头）', () => {
  for (const p of [
    'README.md',
    'src/app.tsx',
    'notes',
    '.png',
    'dir.png/file',
    '',
    'a.svg',
    'a.bmp',
  ]) {
    assert.equal(previewMediaKind(p), null, `${p} 不该被当成媒体`);
  }
});

test('previewMediaArtifact：一格产物，path 原样带过去，size 只取整', () => {
  assert.deepEqual(previewMediaArtifact('shots/cat.png', 2048), {
    id: 'shots/cat.png',
    kind: 'image',
    title: 'cat.png',
    path: 'shots/cat.png',
    mime: 'image/png',
    size: 2048,
  });
  assert.equal(previewMediaArtifact('clips/demo.webm').kind, 'video');
  assert.equal(previewMediaArtifact('clips/demo.webm').mime, 'video/webm');
  assert.equal(previewMediaArtifact('a/b.png', 123.6).size, 124);
  assert.equal(previewMediaArtifact('a/b.png', 0).size, 0);
  assert.equal(previewMediaArtifact('a/b.png', Number.NaN).size, 0);
  assert.equal(previewMediaArtifact('a/b.png', -5).size, 0);
  assert.equal(previewMediaArtifact('README.md'), null);
});

/* ---------------------------------------------------------- 弹窗：文本模式 */

test('文本预览保持老行为：<pre> + 行数/字节 + 复制 + 编辑', () => {
  const html = render({ text: 'alpha\nbeta', onEdit: noop });
  assert.match(html, /data-preview-kind="text"/);
  assert.match(html, /alpha\nbeta/);
  assert.match(html, /data-testid="file-preview-edit"/);
  assert.match(html, /已复制|复制/);
  assert.doesNotMatch(html, /file-preview-media/);
});

/* ---------------------------------------------------------- 弹窗：图片模式 */

test('图片预览：画真 <img>（短命 mt=），没有行数 / 复制 / 编辑 / <pre>', () => {
  seedToken('shots');
  const html = render({
    media: {
      artifact: previewMediaArtifact('shots/cat.png', 2048),
      caps: CAPS,
      origin: ORIGIN,
    },
    onEdit: noop,
  });
  assert.match(html, /data-preview-kind="image"/);
  assert.match(html, /<img /);
  assert.match(
    html,
    /src="http:\/\/box\.local\/api\/files\/raw\?path=shots%2Fcat\.png&amp;mt=mt-shots"/,
  );
  assert.match(html, /alt="cat\.png"/);
  assert.match(html, /圖片|图片 · 2\.0 KB/);
  assert.doesNotMatch(html, /<pre>/);
  assert.doesNotMatch(html, /data-testid="file-preview-edit"/);
  assert.doesNotMatch(html, /aria-label="[^"]*复制/);
  assert.doesNotMatch(html, /media-blocked/);
});

/* ---------------------------------------------------------- 弹窗：视频模式 */

test('视频预览：画 <video controls>，不自动播，没有编辑入口', () => {
  seedToken('clips');
  const html = render({
    path: 'clips/demo.mp4',
    media: {
      artifact: previewMediaArtifact('clips/demo.mp4', 5 * 1024 * 1024),
      caps: CAPS,
      origin: ORIGIN,
    },
    onEdit: noop,
  });
  assert.match(html, /data-preview-kind="video"/);
  assert.match(html, /<video /);
  assert.match(html, /controls=""/);
  assert.doesNotMatch(html, /autoplay/);
  assert.match(
    html,
    /src="http:\/\/box\.local\/api\/files\/raw\?path=clips%2Fdemo\.mp4&amp;mt=mt-shots"/,
  );
  assert.match(html, /视频 · 5\.0 MB/);
  assert.doesNotMatch(html, /<pre>/);
  assert.doesNotMatch(html, /data-testid="file-preview-edit"/);
});

/* ---------------------------------------------------------- 四类降级 */

test('降级 service：没有 files.raw 时只写原因，不挂播放器', () => {
  const html = render({
    media: {
      artifact: previewMediaArtifact('shots/cat.png', 2048),
      caps: { canPreview: false, canGenerate: false },
      origin: ORIGIN,
    },
  });
  assert.match(html, /data-preview-kind="image"/);
  assert.match(html, /data-media-blocked="service"/);
  assert.doesNotMatch(html, /<img /);
  assert.doesNotMatch(html, /<video /);
  assert.match(html, /cat\.png · 2\.0 KB/);
});

test('降级 no_route：没有字节通道（中继 / 演示）时说的是另一句原因', () => {
  const html = render({
    media: {
      artifact: previewMediaArtifact('shots/cat.png', 2048),
      caps: CAPS,
      origin: null,
    },
  });
  assert.match(html, /data-media-blocked="no_route"/);
  assert.doesNotMatch(html, /<img /);
  assert.match(html, /cat\.png · 2\.0 KB/);
});

test('降级 missing_path：绝对路径 / 穿越都不拼进 files.raw', () => {
  for (const bad of ['/etc/passwd.png', '../secret.png']) {
    const html = render({
      path: bad,
      media: {
        artifact: previewMediaArtifact(bad, 1024),
        caps: CAPS,
        origin: ORIGIN,
      },
    });
    assert.match(html, /data-media-blocked="missing_path"/, `${bad} 应被拦下`);
    assert.doesNotMatch(html, /<img /);
    assert.doesNotMatch(html, /files\/raw/);
  }
});

test('降级 unsupported_kind：渲染器不认的 kind 也只写原因', () => {
  const html = render({
    media: {
      artifact: { ...previewMediaArtifact('shots/cat.png', 1024), kind: 'hologram' },
      caps: CAPS,
      origin: ORIGIN,
    },
  });
  assert.match(html, /data-media-blocked="unsupported_kind"/);
  assert.doesNotMatch(html, /<img /);
});

/* --------------------------------------------------- 弹窗源码仍不读 store */

test('FilePreviewDialog 自己不 import store（caps / origin 由 FilePanel 给）', () => {
  const source = readFileSync(path.join(webDir, 'src/components/FilePreviewDialog.tsx'), 'utf8');
  assert.doesNotMatch(source, /store\/useStore/);
});
