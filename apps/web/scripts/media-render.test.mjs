#!/usr/bin/env node
/**
 * 媒体卡片真正渲染出的 DOM（SSR，无浏览器）。
 *
 *   node apps/web/scripts/media-render.test.mjs
 *
 * `media.test.mjs` 钉的是纯逻辑；这一层把真组件用 `react-dom/server` 画出来，
 * 读用户**看得到**的那份 markup：
 *
 *   1. 图片：`loading="lazy"` + `decoding="async"` + 有意义的 `alt`（分镜用格号/台词），
 *      失败只有这一格变成「重试」，不会画成坏图；
 *   2. 音频：`<audio controls>` + 自定义进度 / ±15s / 倍速；Range 不支持时进度条
 *      **disabled** 且写着「该服务不支持拖动」；
 *   3. 视频：`controls playsinline preload="metadata"` + 有封面才给 poster，
 *      **没有** `autoplay`，有全屏按钮；
 *   4. 分镜：竖排、逐格占位，未进入视口不请求图片；
 *   5. `files.raw` 缺失 → 文件名 + 大小 + 「此服务不支持预览」，一个播放器都不挂；
 *   6. `media.generate` 缺失 → 「未配置生成器」，没有按钮。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-media-render-'));
writeFileSync(path.join(outDir, 'package.json'), '{"type":"commonjs"}\n');

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/components/MediaArtifact.tsx'),
    path.join(webDir, 'src/components/MediaImage.tsx'),
    path.join(webDir, 'src/components/MediaAudio.tsx'),
    path.join(webDir, 'src/components/MediaVideo.tsx'),
    path.join(webDir, 'src/components/MediaStoryboard.tsx'),
    path.join(webDir, 'src/components/MediaGenerateRow.tsx'),
    '--outDir',
    outDir,
    '--jsx',
    'react-jsx',
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--esModuleInterop',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { cwd: webDir, stdio: ['ignore', 'ignore', 'inherit'] },
);
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { createElement: h } = React;

const load = (name) => import(pathToFileURL(path.join(outDir, 'components', name)).href);
const { MediaArtifact } = await load('MediaArtifact.js');
const { MediaImage } = await load('MediaImage.js');
const audioModule = await load('MediaAudio.js');
const { MediaAudioView } = audioModule;
const { MediaVideoView } = await load('MediaVideo.js');
const { MediaStoryboardView } = await load('MediaStoryboard.js');
const { MediaGenerateRow } = await load('MediaGenerateRow.js');
const { setLang } = await load('../lib/i18n.js');
const { mediaTokenSession } = await load('../lib/useMediaSrc.js');

test.after(() => rmSync(outDir, { recursive: true, force: true }));

setLang('zh');

const ORIGIN = { mode: 'direct', baseUrl: 'http://box.local', token: 't0k' };
const CAPS = { canPreview: true, canGenerate: true };

/**
 * §41.8：媒体字节的 URL 要先有一个短期令牌。SSR 里 `useEffect` 不会跑，所以在
 * 渲染前把「已经签好了」这一状态直接放进共享授权表 —— 这正是用户看到第二帧的
 * 样子（第一帧由 `pending` 的两条测试覆盖）。
 */
function seedToken(prefix = 'assets', token = 't0k') {
  mediaTokenSession.absorb({ token, prefix, expiresAt: Date.now() + 300_000 }, Date.now());
}
seedToken();

const image = {
  id: 'assets/cover.png',
  kind: 'image',
  title: '雨夜书店 · 封面',
  path: 'assets/cover.png',
  mime: 'image/png',
  size: 1400,
};

const storyboard = {
  id: 'assets/storyboard.png',
  kind: 'storyboard',
  title: '第 1 章分镜',
  path: 'assets/storyboard.png',
  mime: 'application/json',
  size: 4096,
  panels: [
    { id: 'panel-01', path: 'assets/panel-01.png', caption: '雨夜来客' },
    { id: 'panel-02', path: 'assets/panel-02.png' },
    { id: 'panel-03', path: 'assets/panel-03.png', caption: '旧书秘密' },
    { id: 'panel-04', path: 'assets/panel-04.png' },
  ],
};

const audio = {
  id: 'assets/episode.wav',
  kind: 'audio',
  title: '第 1 章配音',
  path: 'assets/episode.wav',
  mime: 'audio/wav',
  size: 9000,
  durationMs: 2000,
};

const video = {
  id: 'assets/episode.mp4',
  kind: 'video',
  title: '预告片',
  path: 'assets/episode.mp4',
  mime: 'video/mp4',
  size: 7530,
  poster: 'assets/poster.png',
  // 时长由容器自己报，产物描述里不带也照样能播。
};

const render = (element) => renderToStaticMarkup(element);
const artifact = (value, extra = {}) =>
  render(h(MediaArtifact, { artifact: value, caps: CAPS, origin: ORIGIN, ...extra }));

const idle = (count) => Array.from({ length: count }, () => ({ phase: 'idle', attempts: 0 }));

/* ------------------------------------------------------------- 1. images */

test('an image is lazy, async-decoded, and its alt is the artifact title', () => {
  const html = artifact(image);
  assert.match(html, /^<figure class="media-artifact" data-media-kind="image"/);
  assert.match(html, /<img[^>]*loading="lazy"/);
  assert.match(html, /<img[^>]*decoding="async"/);
  assert.match(html, /<img[^>]*alt="雨夜书店 · 封面"/);
  assert.match(
    html,
    /src="http:\/\/box\.local\/api\/files\/raw\?path=assets%2Fcover\.png&amp;mt=t0k"/,
  );
  assert.doesNotMatch(html, /amp;token=/, 'the daemon bearer never enters the media URL');
});

test('a failed image is one retry card — never a broken <img>', () => {
  const html = render(
    h(MediaImage, {
      src: 'http://box.local/api/files/raw?path=a.png&token=t',
      alt: '封面',
      phase: 'error',
      onRetry: () => {},
    }),
  );
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-media-phase="error"/);
  assert.match(html, /图片加载失败/);
  assert.match(html, /<button[^>]*>重试<\/button>/);
});

/* -------------------------------------------------------------- 2. audio */

test('the audio card has native controls plus its own seek / ±15s / speed', () => {
  const html = artifact(audio);
  assert.match(html, /<audio[^>]*controls/);
  assert.match(html, /<audio[^>]*preload="metadata"/);
  assert.match(html, /data-media-kind="audio"/);
  // ±15 与倍速是卡片自己的按钮，不是浏览器的。
  assert.match(html, /data-seek-step="-15"[^>]*>−15</);
  assert.match(html, /data-seek-step="15"[^>]*>\+15</);
  assert.match(html, /data-speed="1"[^>]*>1×</);
});

test('before the probe answers, the thumb is inert (unknown ≠ draggable)', () => {
  const html = artifact(audio);
  assert.match(html, /<input[^>]*type="range"[^>]*disabled/);
  assert.match(html, /正在确认是否支持拖动/);
});

test('a Range-capable service gets a real draggable progress control', () => {
  const html = render(
    h(MediaAudioView, {
      artifact: audio,
      src: 'http://box.local/api/files/raw?path=a.wav&token=t',
      range: 'supported',
      state: { phase: 'paused', duration: 120, position: 15, speed: 1, error: null },
      onSeek: () => {},
      onStep: () => {},
      onSpeed: () => {},
      onToggle: () => {},
    }),
  );
  assert.match(html, /<input[^>]*type="range"/);
  assert.doesNotMatch(html, /<input[^>]*disabled/, 'a supported service is draggable');
  assert.match(html, /aria-valuemax="120"/, 'the range is in seconds');
  assert.match(html, /0:15/, 'the elapsed clock');
  assert.match(html, /2:00/, 'the total clock');
  assert.doesNotMatch(html, /该服务不支持拖动/);
});

test('without Range the thumb is disabled and the copy says why', () => {
  const html = render(
    h(MediaAudioView, {
      artifact: audio,
      src: 'http://box.local/api/files/raw?path=a.wav&token=t',
      range: 'unsupported',
      state: { phase: 'paused', duration: 120, position: 15, speed: 1, error: null },
      onSeek: () => {},
      onStep: () => {},
      onSpeed: () => {},
      onToggle: () => {},
    }),
  );
  assert.match(html, /<input[^>]*type="range"[^>]*disabled/);
  assert.match(html, /该服务不支持拖动/);
  assert.match(html, /data-seek-step="-15"[^>]*disabled/);
  // 进度条本身还是显示真实进度，只是不能拖。
  assert.match(html, /data-media-seek="disabled"/);
});

/* -------------------------------------------------------------- 3. video */

test('a video plays metadata-only, inline, with a poster and no autoplay', () => {
  const html = artifact(video);
  assert.match(html, /<video[^>]*controls/);
  assert.match(
    html,
    /<video[^>]*playsinline/i,
    'iOS Safari must play inline, not jump to fullscreen',
  );
  assert.match(html, /<video[^>]*preload="metadata"/);
  assert.match(
    html,
    /<video[^>]*poster="http:\/\/box\.local\/api\/files\/raw\?path=assets%2Fposter\.png/,
  );
  assert.doesNotMatch(html, /autoplay/i, 'a video with sound never starts by itself');
  assert.doesNotMatch(html, /<video[^>]*muted/, 'and it is not muted to sneak past that rule');
  assert.match(html, /data-fullscreen="1"[^>]*>全屏</);
});

test('no poster means no poster attribute (not an empty img)', () => {
  const html = render(
    h(MediaVideoView, {
      artifact: { ...video, poster: undefined },
      src: 'http://box.local/api/files/raw?path=a.mp4&token=t',
    }),
  );
  assert.doesNotMatch(html, /poster=/);
  assert.match(html, /<video/);
});

/* ---------------------------------------------------------- 4. storyboard */

const panelSrcs = Object.fromEntries(
  storyboard.panels.map((panel) => [
    panel.path,
    mediaTokenSession.srcFor('http://box.local', panel.path, Date.now()),
  ]),
);

test('a storyboard is a vertical list of named cells, nothing fetched yet', () => {
  const html = render(
    h(MediaStoryboardView, {
      artifact: storyboard,
      origin: ORIGIN,
      srcs: panelSrcs,
      authPhase: 'ready',
      state: idle(4),
      onRetry: () => {},
    }),
  );
  assert.match(html, /<ol class="media-storyboard" data-storyboard="1"/);
  assert.equal((html.match(/<li/g) ?? []).length, 4);
  assert.match(html, /第 1 格/);
  assert.match(html, /第 4 格/);
  assert.doesNotMatch(html, /<img/, 'cells outside the window have not been requested yet');
  assert.match(html, /data-panel-phase="idle"/);
});

test('visible cells render with a panel alt that names the line', () => {
  const state = idle(4);
  state[0] = { phase: 'loaded', attempts: 0 };
  state[1] = { phase: 'loading', attempts: 0 };
  const html = render(
    h(MediaStoryboardView, {
      artifact: storyboard,
      origin: ORIGIN,
      srcs: panelSrcs,
      authPhase: 'ready',
      state,
      onRetry: () => {},
    }),
  );
  assert.match(html, /alt="第 1 格 · 雨夜来客"/);
  assert.match(html, /alt="第 2 格"/);
  assert.match(html, /loading="lazy"/, 'the cell is lazy as well — the observer is the first gate');
});

test('one broken cell shows its own retry; the others keep their pixels', () => {
  const state = idle(4);
  state[0] = { phase: 'loaded', attempts: 0 };
  state[1] = { phase: 'error', attempts: 1 };
  const html = render(
    h(MediaStoryboardView, {
      artifact: storyboard,
      origin: ORIGIN,
      srcs: panelSrcs,
      authPhase: 'ready',
      state,
      onRetry: () => {},
    }),
  );
  assert.match(html, /alt="第 1 格 · 雨夜来客"/, 'panel 1 is untouched');
  assert.match(html, /data-panel-phase="error"/);
  assert.equal((html.match(/重试/g) ?? []).length, 1, 'exactly one retry, on the broken cell');
});

/* --------------------------------------------------------- 5. degradation */

test('without files.raw nothing mounts: name + size + the reason', () => {
  const html = render(
    h(MediaArtifact, {
      artifact: image,
      caps: { canPreview: false, canGenerate: true },
      origin: ORIGIN,
    }),
  );
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /此服务不支持预览/);
  assert.match(html, /雨夜书店 · 封面/);
  assert.match(html, /1\.4 KB/);
  assert.match(html, /data-media-blocked="service"/);
});

test('files.raw without a byte route (relay) degrades the same way', () => {
  const html = render(h(MediaArtifact, { artifact: image, caps: CAPS, origin: null }));
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-media-blocked="no_route"/);
});

/* ------------------------------------------------- 5b. media authorization */

test('before the token is signed the card says 「正在准备媒体」, never a broken img', () => {
  // 清空授权表 = 用户看到的第一帧（`useEffect` 还没跑）。
  mediaTokenSession.prune(Date.now() + 10_000_000);
  const html = artifact(image);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-media-auth="pending"/);
  assert.match(html, /正在准备媒体/);
  seedToken();
});

test('a refused token degrades to 「此文件需要重新授权」 with one retry', () => {
  mediaTokenSession.prune(Date.now() + 10_000_000);
  mediaTokenSession.refuse('assets');
  const html = artifact(image);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-media-auth="reauthorize"/);
  assert.match(html, /此文件需要重新授权/);
  assert.match(html, /重试|重新授权/);
  // 恢复：后面的用例还要一个可用令牌。
  mediaTokenSession.clearRefusal('assets');
  seedToken();
});

/* ------------------------------------------------------------ 6. generate */

test('without media.generate the row says so and renders no button', () => {
  const html = render(
    h(MediaGenerateRow, {
      caps: { canPreview: true, canGenerate: false },
      onGenerate: async () => ({ ok: true }),
    }),
  );
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /未配置生成器/);
});

test('with media.generate there is exactly one button', () => {
  const html = render(h(MediaGenerateRow, { caps: CAPS, onGenerate: async () => ({ ok: true }) }));
  assert.equal((html.match(/<button/g) ?? []).length, 1);
  assert.match(html, /data-media-generate="1"/);
  assert.match(html, /生成/);
});

/* --------------------------------------------------- 7. the player machine */

test('a duration reported mid-playback never drags the player back to ready', () => {
  const { audioReducer, initialAudioState } = audioModule;
  let state = audioReducer(initialAudioState(), { type: 'load' });
  assert.equal(state.phase, 'loading');
  state = audioReducer(state, { type: 'loaded', duration: 30 });
  assert.equal(state.phase, 'ready');
  state = audioReducer(state, { type: 'play' });
  assert.equal(state.phase, 'playing');
  // `durationchange` 在播放中到达：仍是 playing，进度按新时长夹住。
  state = audioReducer(state, { type: 'loaded', duration: 12 });
  assert.equal(state.phase, 'playing');
  state = audioReducer(state, { type: 'tick', position: 99 });
  assert.equal(state.position, 12, 'the playhead is clamped to the new duration');
});

test('pressing play on a finished track rewinds to the start', () => {
  const { audioReducer, initialAudioState } = audioModule;
  let state = audioReducer(initialAudioState(), { type: 'loaded', duration: 8 });
  state = audioReducer(state, { type: 'ended' });
  assert.equal(state.phase, 'ended');
  state = audioReducer(state, { type: 'play' });
  assert.equal(state.phase, 'playing');
  assert.equal(state.position, 0, 'a dead button at the end is exactly what this prevents');
});

test('a failed video shows one readable line, not a dead frame', () => {
  const html = render(
    h(MediaVideoView, {
      artifact: video,
      src: 'http://box.local/api/files/raw?path=a.mp4&token=t',
      error: '这个文件无法解码',
    }),
  );
  assert.match(html, /role="alert"/);
  assert.match(html, /这个文件无法解码/);
});
