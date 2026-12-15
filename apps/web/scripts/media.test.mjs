#!/usr/bin/env node
/**
 * 媒体渲染与播放 —— 纯逻辑回归（无浏览器）。
 *
 *   node apps/web/scripts/media.test.mjs
 *
 * 这一层钉住的是「语义」，不是像素：
 *
 *   1. 能力位 `files.raw` / `media.generate` 缺失时，预览与「生成」入口都不存在
 *      （不是灰按钮、不是转圈，是一句原因）；
 *   2. 产物只从 `/api/files/raw?path=…&token=…` 取字节，路径先过安全校验；
 *   3. 拖动**只**认 `Accept-Ranges: bytes`；`none` / 缺头 / 网络失败都不是「可拖」；
 *   4. 进度、±15s、倍速的算术都夹在 `[0, duration]` 内；
 *   5. 分镜单格状态机：只有 error 能重试，已加载的不重发；
 *   6. mock 的 `/api/files/raw` 真的返回字节、真的支持 Range（200 / 206 / 416），
 *      并且两张能力位由 `MockTransport` 广播。
 *
 * 依赖 `media.ts` / `mockMedia.ts` 都是无 React 的纯模块，用工作区 tsc 转成
 * CommonJS 后直接 import（同 `question.test.mjs`）。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [
    path.join(webDir, 'src/lib/media.ts'),
    path.join(webDir, 'src/lib/mediaToken.ts'),
    path.join(webDir, 'src/lib/mockMedia.ts'),
    path.join(webDir, 'src/lib/i18n.ts'),
  ],
  'nini-media-',
);
const media = await build.load('media.js');
const tokens = await build.load('mediaToken.js');
const mockMedia = await build.load('mockMedia.js');
const i18n = await build.load('i18n.js');

test.after(() => build.cleanup());

i18n.setLang('zh');

/* ------------------------------------------------------------- 1. capability */

test('both bits are exact matches — a v2 bit is a different bit', () => {
  assert.deepEqual(media.mediaCaps(undefined), { canPreview: false, canGenerate: false });
  assert.deepEqual(media.mediaCaps([]), { canPreview: false, canGenerate: false });
  assert.deepEqual(media.mediaCaps(['files.raw']), { canPreview: true, canGenerate: false });
  assert.deepEqual(media.mediaCaps(['media.generate']), { canPreview: false, canGenerate: true });
  assert.deepEqual(media.mediaCaps(['files.raw.v2', 'media.generate.v2']), {
    canPreview: false,
    canGenerate: false,
  });
  // A junk payload never advertises anything (and never throws).
  assert.deepEqual(media.mediaCaps({ files: true }), { canPreview: false, canGenerate: false });
  assert.equal(media.hasMediaCapability(['files.raw'], media.FILES_RAW_CAPABILITY), true);
  assert.equal(media.hasMediaCapability(null, media.FILES_RAW_CAPABILITY), false);
});

/* --------------------------------------------------------------- 2. artifact */

test('an artifact parses totally: junk is null, optional fields stay optional', () => {
  assert.equal(media.parseMediaArtifact(null), null);
  assert.equal(media.parseMediaArtifact('image/png'), null);
  assert.equal(media.parseMediaArtifact({ kind: 'image' }), null, 'a path is required');
  assert.equal(media.parseMediaArtifact({ kind: 'image', path: 'a.png', size: -1 }), null);
  assert.equal(media.parseMediaArtifact({ kind: 'pdf', path: 'a.pdf', size: 1 }), null);

  const artifact = media.parseMediaArtifact({
    kind: 'image',
    path: 'assets/cover.png',
    size: 1400,
    title: '封面',
    width: 576,
    height: 324,
  });
  assert.equal(artifact.kind, 'image');
  assert.equal(artifact.id, 'assets/cover.png', 'id falls back to the path');
  assert.equal(artifact.mime, 'application/octet-stream', 'a missing mime stays neutral');
  assert.equal(artifact.width, 576);
  assert.equal(artifact.durationMs, undefined, 'absent fields are not invented');
});

test('a storyboard carries its cells, in reading order, with stable ids', () => {
  const artifact = media.parseMediaArtifact({
    kind: 'storyboard',
    path: 'assets/storyboard.png',
    size: 4096,
    panels: [
      { path: 'assets/panel-01.png', caption: '雨夜来客' },
      { path: 'assets/panel-02.png', width: 288 },
      { caption: '没有路径，丢掉' },
      'junk',
    ],
  });
  assert.equal(artifact.panels.length, 2);
  assert.equal(artifact.panels[0].id, 'panel-01', 'id derives from the file name');
  assert.equal(artifact.panels[0].caption, '雨夜来客');
  assert.equal(artifact.panels[1].caption, undefined);
});

test('a file part is a media part when its state carries the descriptor', () => {
  const under = {
    type: 'file',
    path: 'assets/cover.png',
    state: { mime: 'image/png', media: { kind: 'image', path: 'assets/cover.png', size: 1400 } },
  };
  assert.equal(media.isMediaPart(under), true);
  assert.equal(media.mediaArtifactOf(under).kind, 'image');

  // The descriptor may also *be* the state (a direct writer).
  const direct = {
    type: 'file',
    state: { kind: 'audio', path: 'assets/episode.wav', size: 3000 },
  };
  assert.equal(media.mediaArtifactOf(direct).kind, 'audio');

  // A plain attachment (mime only) stays on the old path.
  assert.equal(media.isMediaPart({ type: 'file', state: { mime: 'image/png', id: 'u1' } }), false);
  assert.equal(media.mediaArtifactOf({ type: 'text', state: null }), null);
  assert.equal(media.mediaArtifactOf({ type: 'file', state: { mime: 'image/png' } }), null);
});

/* -------------------------------------------------------------- 3. raw route */

test('unsafe paths never reach a query string', () => {
  assert.equal(media.safeMediaPath('assets/cover.png'), 'assets/cover.png');
  for (const bad of [
    '',
    '/etc/passwd',
    'C:/secret.png',
    '../escape.png',
    'a/../b.png',
    'a//b.png',
    './a.png',
    'data:image/png;base64,AAAA',
    'file:///tmp/x.png',
    'http://evil/x.png',
    'a\u0000b.png',
  ]) {
    assert.equal(media.safeMediaPath(bad), null, `${JSON.stringify(bad)} must be refused`);
  }
});

test('the media URL is one route with a short-lived `mt=`, never the bearer', () => {
  const url = tokens.mediaUrl('http://box.local/', 'assets/雨夜 1.png', 'tok+en/=');
  assert.equal(
    url,
    'http://box.local/api/files/raw?path=assets%2F%E9%9B%A8%E5%A4%9C%201.png&mt=tok%2Ben%2F%3D',
  );
  assert.doesNotMatch(url, /[?&]token=/);
  assert.throws(() => tokens.mediaUrl('http://box.local', '/etc/passwd', 't'), /unsafe/);
});

/* --------------------------------------------------------- 4. range detection */

test('only `bytes` means draggable; `none`, junk and a missing header do not', () => {
  assert.equal(media.rangeSupportedFrom('bytes'), true);
  assert.equal(media.rangeSupportedFrom('BYTES'), true);
  assert.equal(media.rangeSupportedFrom('bytes, none'), true);
  assert.equal(media.rangeSupportedFrom('none'), false);
  assert.equal(media.rangeSupportedFrom(''), false);
  assert.equal(media.rangeSupportedFrom(null), false);
  assert.equal(media.rangeSupportedFrom(undefined), false);

  // A probe we could not complete is *unknown*, not "unsupported" and not "ok".
  assert.equal(media.rangeSupportOf(0, null), 'unknown');
  assert.equal(media.rangeSupportOf(200, 'bytes'), 'supported');
  assert.equal(media.rangeSupportOf(200, null), 'unsupported');
  assert.equal(media.rangeSupportOf(206, 'bytes'), 'supported');
  assert.equal(media.rangeSupportOf(404, null), 'unsupported');
});

test('seeking is offered only with a duration AND a Range-capable service', () => {
  assert.equal(media.canSeek({ duration: 120, range: 'supported' }), true);
  assert.equal(media.canSeek({ duration: 120, range: 'unsupported' }), false);
  assert.equal(media.canSeek({ duration: 120, range: 'unknown' }), false, 'unknown ≠ draggable');
  assert.equal(media.canSeek({ duration: 0, range: 'supported' }), false);
  assert.equal(media.canSeek({ duration: 120, range: 'supported', ready: false }), false);
});

/* ----------------------------------------------------------- 5. player math */

test('every clock change is clamped to [0, duration]', () => {
  assert.equal(media.clampSeek(-5, 60), 0);
  assert.equal(media.clampSeek(999, 60), 60);
  assert.equal(media.clampSeek(Number.NaN, 60), 0);
  assert.equal(media.clampSeek(10, 0), 0, 'an unknown duration pins the playhead to 0');
  assert.equal(media.seekBy(10, 15, 60), 25);
  assert.equal(media.seekBy(55, 15, 60), 60, 'forward 15 never overruns');
  assert.equal(media.seekBy(5, -15, 60), 0, 'back 15 never goes negative');
  assert.equal(media.seekBy(Number.NaN, 15, 60), 15);
});

test('speed cycles 0.5 → 1 → 1.5 → 2 → 0.5 and re-enters at 1', () => {
  assert.equal(media.nextSpeed(0.5), 1);
  assert.equal(media.nextSpeed(1), 1.5);
  assert.equal(media.nextSpeed(1.5), 2);
  assert.equal(media.nextSpeed(2), 0.5);
  assert.equal(media.nextSpeed(1.75), 1);
  assert.equal(media.nextSpeed(Number.NaN), 1);
});

test('the clock reads m:ss and never goes negative', () => {
  assert.equal(media.formatClock(0), '0:00');
  assert.equal(media.formatClock(9.9), '0:09');
  assert.equal(media.formatClock(65), '1:05');
  assert.equal(media.formatClock(3600), '60:00');
  assert.equal(media.formatClock(-4), '0:00');
  assert.equal(media.formatClock(Number.NaN), '0:00');
});

test('errors are classified in a fixed order and never share one line', () => {
  assert.equal(media.classifyMediaError({ status: 404 }), 'not_found');
  assert.equal(media.classifyMediaError({ status: 410 }), 'not_found');
  assert.equal(media.classifyMediaError({ status: 416 }), 'range_unsupported');
  assert.equal(media.classifyMediaError({ range: 'unsupported' }), 'range_unsupported');
  assert.equal(media.classifyMediaError({ message: 'MEDIA_ERR_DECODE' }), 'decode');
  assert.equal(media.classifyMediaError({}), 'unknown');
  const keys = new Set(
    ['not_found', 'range_unsupported', 'decode', 'unknown'].map((kind) =>
      media.mediaErrorKey(kind),
    ),
  );
  assert.equal(keys.size, 4, 'four kinds must produce four distinct copy keys');
});

/* ---------------------------------------------------------- 6. degradation */

test('without files.raw the card names the file and says it cannot preview', () => {
  const caps = media.mediaCaps([]);
  const artifact = { kind: 'image', path: 'assets/cover.png' };
  assert.equal(media.previewBlockReason(caps, artifact), 'service');
  assert.equal(i18n.t(media.previewBlockCopyKey('service')), '此服务不支持预览');

  const ok = media.mediaCaps(['files.raw']);
  assert.equal(media.previewBlockReason(ok, artifact), null);
  assert.equal(media.previewBlockReason(ok, artifact, false), 'no_route', 'relay has no bytes');
  assert.equal(media.previewBlockReason(ok, { kind: 'image', path: '' }), 'missing_path');
  assert.equal(media.previewBlockReason(ok, { kind: 'pdf', path: 'a.pdf' }), 'unsupported_kind');
});

test('without media.generate there is no button, only the reason', () => {
  assert.equal(media.generateBlockReason(media.mediaCaps([])), 'generator');
  assert.equal(media.generateBlockReason(media.mediaCaps(['files.raw'])), 'generator');
  assert.equal(media.generateBlockReason(media.mediaCaps(['media.generate'])), null);
  assert.equal(i18n.t('media.generator.missing'), '未配置生成器');
});

test('file sizes read as sizes, and junk is an em dash', () => {
  assert.equal(media.formatFileSize(0), '0 B');
  assert.equal(media.formatFileSize(812), '812 B');
  assert.equal(media.formatFileSize(1400), '1.4 KB');
  assert.equal(media.formatFileSize(8 * 1024), '8.0 KB');
  assert.equal(media.formatFileSize(3 * 1024 * 1024), '3.0 MB');
  assert.equal(media.formatFileSize(Number.NaN), '—');
  assert.equal(media.formatFileSize(-1), '—');
});

test('alt text names the panel by its index and its line', () => {
  assert.equal(media.panelAlt({ caption: '雨夜来客' }, 0), '第 1 格 · 雨夜来客');
  assert.equal(media.panelAlt({}, 2), '第 3 格');
  assert.equal(media.mediaAlt({ kind: 'image', title: '封面' }), '封面');
  assert.equal(media.mediaAlt({ kind: 'storyboard', title: '第 1 章分镜' }), '第 1 章分镜');
  i18n.setLang('en');
  try {
    assert.equal(media.panelAlt({ caption: 'Rainy night' }, 0), 'Panel 1 · Rainy night');
    assert.equal(media.panelAlt({}, 1), 'Panel 2');
  } finally {
    i18n.setLang('zh');
  }
});

/* ------------------------------------------------------------ 7. storyboard */

test('a storyboard cell only ever moves forward through its own phases', () => {
  let state = media.initialPanels(3);
  assert.deepEqual(
    state.map((panel) => panel.phase),
    ['idle', 'idle', 'idle'],
  );

  state = media.panelsReducer(state, { type: 'load', index: 1 });
  assert.equal(state[1].phase, 'loading');
  state = media.panelsReducer(state, { type: 'load', index: 1 });
  assert.equal(state[1].phase, 'loading', 'loading twice is a no-op');

  state = media.panelsReducer(state, { type: 'loaded', index: 1 });
  assert.equal(state[1].phase, 'loaded');
  state = media.panelsReducer(state, { type: 'load', index: 1 });
  assert.equal(state[1].phase, 'loaded', 'a loaded cell is never asked for again');

  state = media.panelsReducer(state, { type: 'failed', index: 2 });
  assert.equal(state[2].phase, 'error');
  assert.equal(state[2].attempts, 1);
  state = media.panelsReducer(state, { type: 'retry', index: 2 });
  assert.equal(state[2].phase, 'loading');
  assert.equal(state[2].attempts, 2, 'the retry is counted, so a loop is visible');

  // Out-of-range indices and a retry on a non-error cell change nothing.
  const before = state;
  assert.equal(media.panelsReducer(state, { type: 'load', index: 9 }), before);
  assert.equal(media.panelsReducer(state, { type: 'retry', index: 1 }), before);
});

test('the load plan is the visible window ±1, and skips loaded / errored cells', () => {
  const state = media.initialPanels(6);
  assert.deepEqual(
    media.panelLoadPlan(state, [0]),
    [0, 1],
    'the first cell preloads one neighbour',
  );
  assert.deepEqual(media.panelLoadPlan(state, [2, 3]), [1, 2, 3, 4]);
  assert.deepEqual(media.panelLoadPlan(state, []), [], 'nothing visible = nothing to fetch');
  assert.deepEqual(media.panelLoadPlan(state, [99]), []);

  const loaded = media.panelsReducer(state, { type: 'loaded', index: 2 });
  assert.deepEqual(media.panelLoadPlan(loaded, [2]), [1, 3], 'a loaded cell is not re-requested');

  const errored = media.panelsReducer(state, { type: 'failed', index: 1 });
  assert.deepEqual(
    media.panelLoadPlan(errored, [0]),
    [0],
    'an errored cell waits for the explicit retry, it never spins',
  );
});

test('cells that arrive after the first paint get a state (sync pads and trims)', () => {
  const two = media.panelsReducer(media.initialPanels(2), { type: 'sync', count: 4 });
  assert.equal(two.length, 4);
  assert.deepEqual(
    two.map((panel) => panel.phase),
    ['idle', 'idle', 'idle', 'idle'],
  );
  assert.deepEqual(media.panelLoadPlan(two, [3]), [2, 3], 'the late cells are fetchable');
  const one = media.panelsReducer(two, { type: 'sync', count: 1 });
  assert.equal(one.length, 1);
  assert.equal(media.panelsReducer(one, { type: 'sync', count: 1 }), one, 'no-op keeps identity');
});

/* ------------------------------------------------------------------ 8. mock */

test('the mock really serves PNG / WAV / MP4 bytes', () => {
  const paths = Object.keys(mockMedia.MOCK_MEDIA_FILES);
  assert.ok(paths.length >= 3, 'png + wav + mp4 at the very least');
  const P = mockMedia.MOCK_MEDIA_PATHS;
  const png = mockMedia.mockMediaBytes(P.cover);
  assert.equal(png[0], 0x89, 'PNG signature');
  assert.equal(String.fromCharCode(...png.slice(1, 4)), 'PNG');
  const wav = mockMedia.mockMediaBytes(P.episode);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), 'WAVE');
  assert.equal(wav.length > 44, true, 'a WAV header plus samples');
  const mp4 = mockMedia.mockMediaBytes(P.video);
  assert.equal(String.fromCharCode(...mp4.slice(4, 8)), 'ftyp', 'MP4 box header');
  assert.equal(mockMedia.mockMediaBytes('assets/nope.png'), null);
});

test('the mock raw route answers 200, 206 and 416 like the real one', () => {
  const P = mockMedia.MOCK_MEDIA_PATHS;
  const size = mockMedia.mockMediaMeta(P.cover).size;
  assert.equal(mockMedia.mockMediaMeta(P.cover).acceptRanges, 'bytes');

  const full = mockMedia.mockRawRead(P.cover, null);
  assert.equal(full.status, 200);
  assert.equal(full.bytes.length, size);
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['content-length'], String(size));

  const partial = mockMedia.mockRawRead(P.cover, 'bytes=0-9');
  assert.equal(partial.status, 206);
  assert.equal(partial.bytes.length, 10);
  assert.equal(partial.headers['content-range'], `bytes 0-9/${size}`);

  const tail = mockMedia.mockRawRead(P.cover, 'bytes=10-');
  assert.equal(tail.status, 206);
  assert.equal(tail.bytes.length, size - 10);

  const bad = mockMedia.mockRawRead(P.cover, 'bytes=999999-');
  assert.equal(bad.status, 416);
  assert.equal(bad.headers['content-range'], `bytes */${size}`);

  assert.equal(mockMedia.mockRawRead('assets/nope.png', null).status, 404);
});

test('the mock transport advertises both bits and mounts the raw route', async () => {
  // `mock.ts` pulls `@nini/sdk-ts`, which node cannot resolve from the emit
  // dir — so this is a source guard (the browser capture asserts the render).
  const source = await readFile(path.join(webDir, 'src/lib/mock.ts'), 'utf8');
  assert.match(source, /'files\.raw'/, 'files.raw is advertised');
  assert.match(source, /'media\.generate'/, 'media.generate is advertised');
  assert.match(source, /\/api\/files\/raw/, 'the raw route is mounted');
  assert.match(source, /seedMedia\(\)/, 'the demo carries a media turn');
  assert.match(source, /mockRawRead\(/, 'the route delegates to the shared mock bytes');
});
