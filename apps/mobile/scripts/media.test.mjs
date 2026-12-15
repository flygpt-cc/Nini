#!/usr/bin/env node
/**
 * T796 — media rendering & playback on the phone (pure rules, no device).
 *
 *   node apps/mobile/scripts/media.test.mjs
 *
 * The players themselves (`expo-audio` / `expo-video`) need a device, but every
 * decision around them is a dependency-free module under `src/media`:
 *
 *   1. capability gate — `files.raw` alone decides whether anything may render;
 *      `media.generate` alone decides whether a 生成 entry exists;
 *   2. every media URL is built through `/api/files/raw` with `path` + `token`;
 *      a bare filesystem path or a `data:` URI is refused outright;
 *   3. ETag bookkeeping is a conditional request (`If-None-Match`), never a
 *      base64 copy of the bytes in memory;
 *   4. the player state machine clamps every seek (neg → 0, past the end →
 *      duration) and classifies errors (missing / no Range / decode);
 *   5. panels lazy-load and a failed panel only ever affects that one panel;
 *   6. audio and video are mutually exclusive through one focus arbiter;
 *   7. static wiring: the components import the SDK 58 players (not `expo-av`),
 *      gate on the capability, and every tap target is 44pt.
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
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-media-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/media/capabilities.ts'),
    path.join(appRoot, 'src/media/url.ts'),
    path.join(appRoot, 'src/media/tokens.ts'),
    path.join(appRoot, 'src/media/player.ts'),
    path.join(appRoot, 'src/media/panels.ts'),
    path.join(appRoot, 'src/media/focus.ts'),
    path.join(appRoot, 'src/media/api.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const importMedia = async (name) =>
  await import(pathToFileURL(path.join(outDir, 'media', `${name}.js`)).href);

const caps = await importMedia('capabilities');
const url = await importMedia('url');
const player = await importMedia('player');
const panels = await importMedia('panels');
const focus = await importMedia('focus');
const mediaApi = await importMedia('api');
const tokens = await importMedia('tokens');

const { MESSAGES, setLang, t } = await import(
  pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href
);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const pkg = JSON.parse(source('package.json'));
const appJson = JSON.parse(source('app.json')).expo;

const artifact = {
  id: 'a1',
  kind: 'image',
  title: 'cover.png',
  path: 'media/cover.png',
  mime: 'image/png',
  size: 2048,
};

/* -------------------------------------------------------------- capabilities */

test('capability gate: no bit, no player / no generate entry', () => {
  assert.equal(caps.hasMediaCapability(null, caps.FILES_RAW_CAPABILITY), false);
  assert.equal(caps.hasMediaCapability([], caps.FILES_RAW_CAPABILITY), false);
  assert.equal(caps.hasMediaCapability(['files.raw'], caps.FILES_RAW_CAPABILITY), true);
  // `files.raw.v2` must not satisfy `files.raw` (exact bit match).
  assert.equal(caps.hasMediaCapability(['files.raw.v2'], caps.FILES_RAW_CAPABILITY), false);

  assert.deepEqual(caps.mediaCaps(['files.raw']), { canPreview: true, canGenerate: false });
  assert.deepEqual(caps.mediaCaps(['media.generate']), { canPreview: false, canGenerate: true });
  assert.deepEqual(caps.mediaCaps(null), { canPreview: false, canGenerate: false });
});

test('preview degradation names its reason instead of rendering a dead player', () => {
  const blocked = caps.previewBlockReason({ canPreview: false, canGenerate: true }, artifact);
  assert.equal(blocked, 'service');
  assert.equal(caps.previewBlockReason({ canPreview: true, canGenerate: false }, artifact), null);
  assert.equal(
    caps.previewBlockReason({ canPreview: true, canGenerate: false }, { ...artifact, path: '' }),
    'missing_path',
  );
  assert.equal(
    caps.previewBlockReason({ canPreview: true, canGenerate: false }, { ...artifact, kind: 'pdf' }),
    'unsupported_kind',
  );
});

test('generate gate: missing bit means "未配置生成器", never a spinner', () => {
  assert.equal(caps.generateBlockReason({ canPreview: true, canGenerate: false }), 'generator');
  assert.equal(caps.generateBlockReason({ canPreview: true, canGenerate: true }), null);
});

test('the generate request is driven through the transport seam (mock, no daemon)', async () => {
  const calls = [];
  const fake = {
    async request(method, path, body) {
      calls.push({ method, path, body });
      return {};
    },
  };
  const result = await mediaApi.requestMediaGenerate(fake, { sessionId: 's1' });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls, [
    { method: 'POST', path: '/api/media/generate', body: { session_id: 's1' } },
  ]);

  // A transport throw is a readable failure, not an unhandled rejection.
  const offline = {
    async request() {
      throw new Error('offline');
    },
  };
  assert.deepEqual(await mediaApi.requestMediaGenerate(offline, { sessionId: 's1' }), {
    ok: false,
    error: 'offline',
  });

  // An explicit `{ ok: false }` body is preserved.
  const refused = {
    async request() {
      return { ok: false, error: 'no generator' };
    },
  };
  assert.deepEqual(await mediaApi.requestMediaGenerate(refused, { sessionId: 's1' }), {
    ok: false,
    error: 'no generator',
  });
});

test('artifact parser is total: bad rows are dropped, unknown fields kept ignorable', () => {
  const good = caps.parseMediaArtifact(artifact);
  assert.deepEqual(good, artifact);
  assert.equal(caps.parseMediaArtifact(null), null);
  assert.equal(caps.parseMediaArtifact({ ...artifact, kind: 'pdf' }), null);
  assert.equal(caps.parseMediaArtifact({ ...artifact, path: '' }), null);
  assert.equal(caps.parseMediaArtifact({ ...artifact, size: -1 }), null);

  const story = caps.parseMediaArtifact({
    ...artifact,
    kind: 'storyboard',
    panels: [
      { id: 'p1', path: 'media/p1.png', width: 1280, height: 720 },
      { path: 'media/p2.png' },
      { id: 'p3', path: '' },
    ],
  });
  assert.equal(story.panels.length, 2);
  // A panel without an id gets a stable generated one.
  assert.equal(story.panels[1].id, 'p2');
});

test('media artifacts are read out of message `file` parts, deduped by id', () => {
  const messages = [
    {
      parts: [
        { type: 'text', text: 'hi' },
        { type: 'file', state: { media: artifact } },
      ],
    },
    { parts: [{ type: 'file', state: artifact }] },
    { parts: [{ type: 'file', state: { media: { ...artifact, id: 'a2', kind: 'audio' } } }] },
  ];
  const list = caps.mediaArtifactsFromMessages(messages);
  assert.deepEqual(
    list.map((item) => item.id),
    ['a1', 'a2'],
  );
});

/* ------------------------------------------------------------------ raw URLs */

test('media URLs always go through /api/files/raw — never a bare path or data:', () => {
  const uri = url.rawMediaUrl('http://127.0.0.1:4096', 'media/cover.png', 'mt-1');
  assert.equal(uri, 'http://127.0.0.1:4096/api/files/raw?path=media%2Fcover.png&mt=mt-1');
  assert.equal(uri.includes('token='), false, 'the daemon bearer never enters a media URL');
  assert.ok(uri.includes('/api/files/raw?'));
  assert.equal(uri.startsWith('data:'), false);
  assert.equal(uri.startsWith('file:'), false);
  assert.equal(uri.includes('/media/cover.png'), false, 'the path is a query, not a segment');
  // Trailing slash on the base is tolerated.
  assert.equal(url.rawMediaUrl('http://127.0.0.1:4096/', 'media/cover.png', 'mt-1'), uri);
});

test('unsafe paths are refused, not silently encoded into a request', () => {
  for (const bad of [
    '',
    '/etc/passwd',
    '../secret',
    'a/../../b',
    'data:image/png;base64,AA',
    'C:/x.png',
  ]) {
    assert.throws(() => url.rawMediaUrl('http://h', bad, 't'), /unsafe media path/);
  }
});

test('relay / demo / no-token have no byte route: the source helper returns null', () => {
  assert.equal(url.mediaSourceFor({ mode: 'relay' }, artifact, null, 'mt-1'), null);
  assert.equal(url.mediaSourceFor({ mode: 'demo' }, artifact, null, 'mt-1'), null);
  // §41.8: without a short-lived media token there is no URL at all — the
  // long-term bearer is never a fallback.
  assert.equal(
    url.mediaSourceFor({ mode: 'direct', baseUrl: 'http://h', token: 'bearer' }, artifact, null, null),
    null,
  );
  assert.deepEqual(
    url.mediaSourceFor({ mode: 'direct', baseUrl: 'http://h', token: 'bearer' }, artifact, null, 'mt-1'),
    {
      uri: 'http://h/api/files/raw?path=media%2Fcover.png&mt=mt-1',
      headers: {},
    },
  );
});

test('ETag is a conditional request header, never base64 bytes', () => {
  const base = { mode: 'direct', baseUrl: 'http://h', token: 't' };
  const source = url.mediaSourceFor(base, artifact, 'W/"abc"', 'mt-1');
  assert.deepEqual(source.headers, { 'If-None-Match': 'W/"abc"' });
  assert.equal('data' in source, false);
  assert.deepEqual(url.ifNoneMatch(null), {});
  assert.deepEqual(url.ifNoneMatch(''), {});
  assert.deepEqual(url.ifNoneMatch('x'), { 'If-None-Match': 'x' });
});

test('ETag store round-trips and is bounded (oldest entries fall out)', () => {
  let store = url.emptyEtagStore();
  store = url.withEtag(store, 'media/a.png', 'e1');
  store = url.withEtag(store, 'media/b.png', 'e2');
  const parsed = url.parseEtagStore(url.serializeEtagStore(store));
  assert.equal(url.etagFor(parsed, 'media/a.png'), 'e1');
  assert.equal(url.etagFor(parsed, 'media/b.png'), 'e2');
  assert.equal(url.etagFor(parsed, 'media/c.png'), null);
  // Junk never throws.
  assert.deepEqual(url.parseEtagStore('not json'), {});
  assert.deepEqual(url.parseEtagStore(null), {});
  // Cap: the oldest key is evicted, the newest stays.
  let capped = url.emptyEtagStore();
  for (let i = 0; i < url.ETAG_STORE_LIMIT + 5; i += 1) {
    capped = url.withEtag(capped, `media/${i}.png`, `e${i}`);
  }
  assert.equal(Object.keys(capped).length, url.ETAG_STORE_LIMIT);
  assert.equal(url.etagFor(capped, 'media/0.png'), null);
  assert.ok(url.etagFor(capped, `media/${url.ETAG_STORE_LIMIT + 4}.png`));
});

/* -------------------------------------------------------------- player rules */

test('seek clamps at both ends: negative → 0, past the end → duration, NaN → 0', () => {
  assert.equal(player.clampSeek(-5, 120), 0);
  assert.equal(player.clampSeek(0, 120), 0);
  assert.equal(player.clampSeek(30, 120), 30);
  assert.equal(player.clampSeek(500, 120), 120);
  assert.equal(player.clampSeek(Number.NaN, 120), 0);
  assert.equal(player.clampSeek(10, 0), 0);
  assert.equal(player.clampSeek(10, Number.NaN), 0);
});

test('±15s never runs off the ends; speed cycles 0.5 → 1 → 1.5 → 2 → 0.5', () => {
  assert.equal(player.SEEK_STEP_SECONDS, 15);
  assert.equal(player.seekBy(20, -15, 60), 5);
  assert.equal(player.seekBy(5, -15, 60), 0);
  assert.equal(player.seekBy(50, 15, 60), 60);
  assert.deepEqual([...player.PLAYBACK_SPEEDS], [0.5, 1, 1.5, 2]);
  let speed = 1;
  const seen = [];
  for (let i = 0; i < 4; i += 1) {
    speed = player.nextSpeed(speed);
    seen.push(speed);
  }
  assert.deepEqual(seen, [1.5, 2, 0.5, 1]);
  assert.equal(player.nextSpeed(9), 1, 'an unknown speed re-enters the cycle at 1');
});

test('state machine: load → ready → play → pause → ended, with a seek clamp', () => {
  let state = player.initialPlayerState();
  assert.equal(state.phase, 'idle');
  state = player.playerReducer(state, { type: 'load' });
  assert.equal(state.phase, 'loading');
  state = player.playerReducer(state, { type: 'loaded', duration: 120 });
  assert.equal(state.phase, 'ready');
  assert.equal(state.duration, 120);
  state = player.playerReducer(state, { type: 'play' });
  assert.equal(state.phase, 'playing');
  state = player.playerReducer(state, { type: 'seek', position: 999 });
  assert.equal(state.position, 120, 'seek past the end clamps to duration');
  state = player.playerReducer(state, { type: 'seek', position: -3 });
  assert.equal(state.position, 0);
  state = player.playerReducer(state, { type: 'pause' });
  assert.equal(state.phase, 'paused');
  state = player.playerReducer(state, { type: 'ended' });
  assert.equal(state.phase, 'ended');
  assert.equal(state.position, 120);
  // Replaying after the end goes back to the start, not to "ended".
  state = player.playerReducer(state, { type: 'play' });
  assert.equal(state.phase, 'playing');
  assert.equal(state.position, 0);
});

test('errors are classified into three readable kinds', () => {
  assert.equal(player.classifyMediaError({ status: 404 }), 'not_found');
  assert.equal(player.classifyMediaError({ status: 410 }), 'not_found');
  assert.equal(player.classifyMediaError({ status: 416 }), 'range_unsupported');
  assert.equal(player.classifyMediaError({ rangeSupported: false }), 'range_unsupported');
  assert.equal(player.classifyMediaError({ message: 'decode failed' }), 'decode');
  assert.equal(player.classifyMediaError({ message: 'Unsupported format' }), 'decode');
  assert.equal(player.classifyMediaError({}), 'unknown');
  // Distinct copy key per kind — the UI never shows one generic line.
  const keys = ['not_found', 'range_unsupported', 'decode', 'unknown'].map(player.errorKey);
  assert.equal(new Set(keys).size, 4);
  let state = player.initialPlayerState();
  state = player.playerReducer(state, { type: 'fail', error: 'not_found' });
  assert.equal(state.phase, 'error');
  assert.equal(state.error, 'not_found');
  state = player.playerReducer(state, { type: 'retry' });
  assert.equal(state.phase, 'loading');
  assert.equal(state.error, null);
});

test('seeking is only offered when Range is supported and there is a duration', () => {
  const ready = { ...player.initialPlayerState(), phase: 'ready', duration: 60 };
  assert.equal(player.canSeek(ready, true), true);
  assert.equal(player.canSeek(ready, false), false);
  assert.equal(player.canSeek({ ...ready, duration: 0 }, true), false);
  assert.equal(player.canSeek({ ...ready, phase: 'loading' }, true), false);
});

test('clock formatting is stable for zero, minutes and a missing duration', () => {
  assert.equal(player.formatClock(0), '0:00');
  assert.equal(player.formatClock(5), '0:05');
  assert.equal(player.formatClock(65), '1:05');
  assert.equal(player.formatClock(3600), '60:00');
  assert.equal(player.formatClock(Number.NaN), '0:00');
  assert.equal(player.formatClock(-1), '0:00');
});

test('Accept-Ranges parsing: only "bytes" enables dragging', () => {
  assert.equal(player.rangeSupportedFrom('bytes'), true);
  assert.equal(player.rangeSupportedFrom('bytes, none'), true);
  assert.equal(player.rangeSupportedFrom('none'), false);
  assert.equal(player.rangeSupportedFrom(null), false);
  assert.equal(player.rangeSupportedFrom(''), false);
});

/* ----------------------------------------------------------------- panels */

test('panels start idle and load on demand, one at a time', () => {
  let state = panels.initialPanels(4);
  assert.equal(state.length, 4);
  assert.ok(state.every((panel) => panel.phase === 'idle'));
  assert.deepEqual(panels.panelLoadPlan(state, 0, 1), [0, 1]);
  state = panels.panelsReducer(state, { type: 'load', index: 0 });
  assert.equal(state[0].phase, 'loading');
  assert.equal(state[1].phase, 'idle');
  state = panels.panelsReducer(state, { type: 'loaded', index: 0, etag: 'e0' });
  assert.equal(state[0].phase, 'loaded');
  assert.equal(state[0].etag, 'e0');
  assert.deepEqual(
    panels.panelLoadPlan(state, 0, 1),
    [1],
    'already-loaded panels are not re-asked',
  );
});

test('a failed panel only affects that panel; retry is per-panel', () => {
  let state = panels.initialPanels(3);
  state = panels.panelsReducer(state, { type: 'loaded', index: 0, etag: null });
  state = panels.panelsReducer(state, { type: 'failed', index: 1 });
  assert.equal(state[1].phase, 'error');
  assert.equal(state[1].attempts, 1);
  assert.equal(state[0].phase, 'loaded', 'panel 0 keeps its pixels');
  assert.equal(state[2].phase, 'idle', 'panel 2 is untouched');
  // Panel 2 still loads even though its neighbour failed.
  assert.deepEqual(panels.panelLoadPlan(state, 2, 0), [2]);
  // Retrying panel 1 touches nothing else.
  const retried = panels.panelsReducer(state, { type: 'retry', index: 1 });
  assert.equal(retried[1].phase, 'loading');
  assert.equal(retried[1].attempts, 2);
  assert.equal(retried[0].phase, 'loaded');
  assert.equal(retried[2].phase, 'idle');
  assert.equal(panels.panelRetryable(state, 1), true, 'an errored cell offers retry');
  assert.equal(panels.panelRetryable(retried, 1), false, 'retrying clears the affordance');
  assert.equal(panels.panelRetryable(retried, 0), false);
});

test('visible window is clamped and preloads one neighbour on each side', () => {
  assert.deepEqual(panels.visiblePanelWindow(0, 300, 600, 10), { first: 0, last: 2 });
  assert.deepEqual(panels.visiblePanelWindow(900, 300, 600, 10), { first: 2, last: 5 });
  assert.deepEqual(panels.visiblePanelWindow(0, 300, 600, 0), { first: 0, last: -1 });
  // Scrolled past the end: show the tail, not an empty window.
  assert.deepEqual(panels.visiblePanelWindow(99999, 300, 600, 4), { first: 2, last: 3 });
  // Out-of-range indices are dropped from a plan.
  const state = panels.initialPanels(2);
  assert.deepEqual(panels.panelLoadPlan(state, 5, 2), []);
});

/* ------------------------------------------------------------------- focus */

test('one media focus: a video claim silences audio, releasing does not resume it', () => {
  const arbiter = new focus.MediaFocus();
  const heard = [];
  const unsubscribe = arbiter.subscribe((owner) => heard.push(owner));
  arbiter.claim('audio');
  assert.equal(arbiter.current(), 'audio');
  arbiter.claim('video');
  assert.equal(arbiter.current(), 'video');
  assert.deepEqual(heard, ['audio', 'video']);
  // Audio sees the new owner and is responsible for pausing itself.
  assert.equal(focus.shouldPause('audio', arbiter.current()), true);
  arbiter.release('audio'); // not the owner — no-op
  assert.equal(arbiter.current(), 'video');
  arbiter.release('video');
  assert.equal(arbiter.current(), null);
  assert.equal(focus.shouldPause('audio', arbiter.current()), false);
  unsubscribe();
  arbiter.claim('audio');
  assert.deepEqual(heard, ['audio', 'video', null], 'unsubscribed listeners are detached');
});

/* -------------------------------------------------------------------- copy */

test('media copy is complete in both languages and English carries no Chinese', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('mobile.media.'));
  assert.ok(keys.length >= 20, `expected media copy, found ${keys.length}`);
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
  }

  setLang('zh');
  assert.equal(t('mobile.media.title'), '媒体');
  assert.equal(t('mobile.media.generate'), '生成');
  assert.equal(t('mobile.media.generatorMissing'), '未配置生成器');
  assert.equal(t('mobile.media.serviceUnsupported'), '此服务不支持预览');
  assert.equal(t('mobile.media.audio.noRange'), '服务不支持 Range，进度不可拖动');
  assert.equal(t('mobile.media.panel', { index: 2 }), '第 2 格');
  assert.equal(t('mobile.media.error.notFound'), '文件不存在');

  setLang('en');
  assert.equal(t('mobile.media.title'), 'Media');
  assert.equal(t('mobile.media.generate'), 'Generate');
  assert.equal(t('mobile.media.generatorMissing'), 'No generator configured');
  assert.equal(t('mobile.media.serviceUnsupported'), 'This service does not support previews');
  assert.equal(
    t('mobile.media.audio.noRange'),
    'This service does not support Range; seeking is unavailable',
  );
  assert.equal(t('mobile.media.panel', { index: 2 }), 'Panel 2');
  assert.equal(t('mobile.media.error.notFound'), 'File not found');
  setLang('zh');
});

/* ------------------------------------------------------------ static wiring */

test('SDK 58 players only: expo-audio + expo-video, never expo-av', () => {
  assert.ok(pkg.dependencies['expo-audio'], 'expo-audio is a dependency');
  assert.ok(pkg.dependencies['expo-video'], 'expo-video is a dependency');
  assert.equal(pkg.dependencies['expo-av'], undefined, 'expo-av is deprecated on SDK 58');
  assert.match(pkg.dependencies['expo-audio'], /^~58\./);
  assert.match(pkg.dependencies['expo-video'], /^~58\./);

  assert.match(source('src/components/media/AudioPlayerCard.tsx'), /from 'expo-audio'/);
  assert.match(source('src/components/media/VideoPlayerCard.tsx'), /from 'expo-video'/);
  for (const file of [
    'src/media/capabilities.ts',
    'src/media/url.ts',
    'src/media/player.ts',
    'src/media/panels.ts',
    'src/media/focus.ts',
    'src/components/media/MediaImage.tsx',
    'src/components/media/AudioPlayerCard.tsx',
    'src/components/media/VideoPlayerCard.tsx',
    'src/screens/MediaScreen.tsx',
  ]) {
    assert.doesNotMatch(source(file), /expo-av/, `${file} must not import expo-av`);
  }
});

test('every player is behind the capability gate, and the generate entry too', () => {
  const view = source('src/components/media/MediaArtifactView.tsx');
  assert.match(view, /previewBlockReason/);
  assert.match(view, /canPreview/);
  const generate = source('src/components/media/GenerateButton.tsx');
  assert.match(generate, /generateBlockReason|canGenerate/);
  assert.match(generate, /mobile\.media\.generatorMissing/);

  const screen = source('src/screens/MediaScreen.tsx');
  assert.match(screen, /useStore\(\)/);
  assert.match(screen, /capabilities/);
  assert.match(screen, /GenerateButton/);
});

test('media bytes use files.raw (headers for ETag), never base64 in memory', () => {
  const image = source('src/components/media/MediaImage.tsx');
  assert.match(image, /useMediaSource/);
  assert.match(image, /onError/);
  assert.match(image, /mobile\.media\.image\.retry/);
  const audio = source('src/components/media/AudioPlayerCard.tsx');
  assert.match(audio, /useMediaSource/);
  assert.match(audio, /headers/);
  const video = source('src/components/media/VideoPlayerCard.tsx');
  assert.match(video, /useMediaSource/);
  assert.match(video, /headers/);
  // The hook itself is the only place a media URL is built.
  const hook = source('src/components/media/useMediaSource.ts');
  assert.match(hook, /mediaSourceFor/);
  assert.match(hook, /mintMediaToken/);
  for (const file of [
    'src/components/media/MediaImage.tsx',
    'src/components/media/AudioPlayerCard.tsx',
    'src/components/media/VideoPlayerCard.tsx',
  ]) {
    assert.doesNotMatch(source(file), /base64/i, `${file} must not keep bytes as base64`);
  }
});

test('audio and video go through one focus arbiter (no two soundtracks)', () => {
  const audio = source('src/components/media/AudioPlayerCard.tsx');
  assert.match(audio, /claim\('audio'\)/);
  assert.match(audio, /shouldPause\('audio'/);
  const video = source('src/components/media/VideoPlayerCard.tsx');
  assert.match(video, /claim\('video'\)/);
});

test('every tap target is 44pt and every control has an accessibility label', () => {
  for (const file of [
    'src/components/media/MediaImage.tsx',
    'src/components/media/AudioPlayerCard.tsx',
    'src/components/media/VideoPlayerCard.tsx',
    'src/components/media/GenerateButton.tsx',
  ]) {
    const src = source(file);
    assert.match(src, /MEDIA_TOUCH_TARGET/, `${file} uses the shared 44pt token`);
    assert.match(src, /accessibilityLabel/, `${file} labels its controls`);
  }
  assert.equal(player.MEDIA_TOUCH_TARGET, 44);
});

test('background playback is configured explicitly, not a dead toggle', () => {
  // The audio plugin is in app.json (iOS background audio mode), and the player
  // asks expo-audio for background playback before claiming the capability.
  assert.ok(
    appJson.plugins.some((plugin) =>
      Array.isArray(plugin) ? plugin[0] === 'expo-audio' : plugin === 'expo-audio',
    ),
    'app.json must enable the expo-audio plugin (background playback)',
  );
  const audio = source('src/components/media/AudioPlayerCard.tsx');
  assert.match(audio, /setAudioModeAsync/);
  assert.match(audio, /shouldPlayInBackground:\s*true/);
  // Only shown once the mode was accepted — no promise before it.
  assert.match(audio, /mobile\.media\.audio\.background/);
});

test('storyboard renders panels vertically and isolates failures', () => {
  const story = source('src/components/media/StoryboardPanels.tsx');
  assert.match(story, /FlatList/);
  assert.match(story, /panelsReducer/);
  assert.match(story, /panelLoadPlan|panelRetryable/);
  assert.match(story, /mobile\.media\.panel/);
});

/* ------------------------------------------------- media tokens (contract §41.8) */

const T0 = Date.parse('2026-12-13T08:00:00.000Z');
const BASE = 'http://127.0.0.1:4096';

function fakeClock(start) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
    },
  };
}

let mintCounter = 0;
function grantFor(prefix, clock, ttlMs = 300_000) {
  mintCounter += 1;
  return { token: `mt-${mintCounter}`, prefix, expiresAt: clock.now() + ttlMs };
}

/** A daemon stand-in: grants expire, and the prefix is enforced. */
function fakeServer(clock) {
  const grants = new Map();
  const requests = [];
  return {
    issue(prefix, token, ttlMs) {
      grants.set(token, { prefix, expiresAt: clock.now() + ttlMs });
      return token;
    },
    get(url) {
      const parsed = new URL(url);
      const mt = parsed.searchParams.get('mt');
      const file = parsed.searchParams.get('path');
      const grant = grants.get(mt);
      requests.push({ file, mt });
      if (!grant || grant.expiresAt <= clock.now()) return 401;
      const covered = file === grant.prefix || file.startsWith(`${grant.prefix}/`);
      return covered ? 200 : 401;
    },
    requests,
  };
}

test('minting sends the bearer in a header and asks for the directory prefix', async () => {
  const clock = fakeClock(T0);
  const calls = [];
  const fetchImpl = async (input, init) => {
    calls.push({ input, init });
    return {
      status: 200,
      json: async () => ({
        token: 'mt-1',
        expires_at: new Date(T0 + 300_000).toISOString(),
        scope: { prefix: 'media', root: '/w' },
      }),
    };
  };
  const result = await tokens.mintMediaToken(fetchImpl, `${BASE}/`, 'bearer', 'media/cover.png', clock.now());
  assert.equal(result.grant.prefix, 'media');
  assert.equal(calls[0].input, `${BASE}/api/files/raw/token`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer bearer');
  assert.equal(calls[0].input.includes('token='), false, 'no credential in the URL');
  assert.deepEqual(JSON.parse(calls[0].init.body), { path: 'media' });
});

test('a refused / unreachable mint is a readable failure, not a dead player', async () => {
  assert.deepEqual(
    await tokens.mintMediaToken(async () => ({ status: 401 }), BASE, 'b', 'media/cover.png', T0),
    { failure: 'reauthorize' },
  );
  assert.deepEqual(
    await tokens.mintMediaToken(
      async () => {
        throw new Error('offline');
      },
      BASE,
      'b',
      'media/cover.png',
      T0,
    ),
    { failure: 'network' },
  );
});

test('a refused token degrades to 「此文件需要重新授权」 and a retry clears it', () => {
  const clock = fakeClock(T0);
  const session = new tokens.MediaTokenSession();
  assert.equal(tokens.authPhaseFor(session, 'media/cover.png', clock.now()), 'pending');
  session.refuse('media');
  assert.equal(tokens.authPhaseFor(session, 'media/cover.png', clock.now()), 'reauthorize');
  assert.equal(session.srcFor(BASE, 'media/cover.png', clock.now()), null);
  session.clearRefusal('media');
  session.absorb(grantFor('media', clock), clock.now());
  assert.equal(tokens.authPhaseFor(session, 'media/cover.png', clock.now()), 'ready');
});

test('the scope is the directory; unsafe paths have no scope and no URL', () => {
  assert.equal(tokens.tokenScopeFor('media/cover.png'), 'media');
  assert.equal(tokens.tokenScopeFor('media/a/b.mp4'), 'media/a');
  assert.equal(tokens.tokenScopeFor('cover.png'), 'cover.png');
  for (const bad of ['', '/etc/passwd', '../secret', 'data:image/png;base64,AA']) {
    assert.equal(tokens.tokenScopeFor(bad), null);
  }
  const session = new tokens.MediaTokenSession();
  assert.equal(session.srcFor(BASE, '/etc/passwd', T0), null);
});

test('renewal happens before expiry and the old URL keeps working until it dies', () => {
  const clock = fakeClock(T0);
  const session = new tokens.MediaTokenSession();
  const first = grantFor('media', clock, 300_000);
  session.absorb(first, clock.now());
  const firstUrl = session.srcFor(BASE, 'media/cover.png', clock.now());
  assert.match(firstUrl, /mt=mt-\d+/);

  clock.advance(239_000);
  assert.equal(session.needsMint('media', clock.now()), false);
  clock.advance(1_000);
  assert.equal(session.needsMint('media', clock.now()), true);
  const second = grantFor('media', clock, 300_000);
  session.absorb(second, clock.now());
  // Renewal replaced what the *next* request uses; it did not revoke the old one.
  assert.notEqual(session.srcFor(BASE, 'media/cover.png', clock.now()), firstUrl);

  clock.advance(60_000); // 300 s after the first mint
  assert.equal(session.tokenFor('media', clock.now()), second.token);
  assert.equal(session.needsMint('media', clock.now()), false);
});

/**
 * 「过期不中断」：假时钟 + 假元素 + 假服务端把长播走一遍。
 *
 *   - 元素只加载一次 URL，之后从自己的缓冲继续；
 *   - 续签在过期前发生，元素手里的 URL 不换（换 = 从头加载 = 断）；
 *   - 旧令牌过期后元素一次都没被打断，而需要新字节时用续签后的 URL 仍 200。
 */
test('the clip keeps playing after the old token expires (fake clock + fake element)', () => {
  const clock = fakeClock(T0);
  const server = fakeServer(clock);
  const session = new tokens.MediaTokenSession();
  session.absorb(
    { token: server.issue('media', 'mt-1', 300_000), prefix: 'media', expiresAt: clock.now() + 300_000 },
    clock.now(),
  );

  const element = {
    src: session.srcFor(BASE, 'media/long.mp3', clock.now()),
    buffered: true,
    reloads: 0,
  };
  assert.equal(server.get(element.src), 200, 'the first request is authorized');

  // 260 s in: renewal fires; the element keeps its URL.
  clock.advance(260_000);
  assert.equal(session.needsMint('media', clock.now()), true);
  session.absorb(
    { token: server.issue('media', 'mt-2', 300_000), prefix: 'media', expiresAt: clock.now() + 300_000 },
    clock.now(),
  );
  assert.match(element.src, /mt=mt-1$/, 'playing element is not reloaded by a renewal');

  // 320 s in: the first token is dead, playback is not.
  clock.advance(60_000);
  assert.equal(server.get(element.src), 401, 'the old URL really is expired');
  assert.equal(element.reloads, 0, 'nothing reloaded the element');
  assert.equal(element.buffered, true);
  const fresh = session.srcFor(BASE, 'media/long.mp3', clock.now());
  assert.equal(server.get(fresh), 200, 'the renewed URL serves the bytes');
  assert.equal(session.tokenFor('media', clock.now()), 'mt-2');
});

test('T1024: a frozen background app measures renewal due scopes on AppState active', () => {
  const clock = fakeClock(T0);
  const session = new tokens.MediaTokenSession();
  const scope = tokens.tokenScopeFor('media/cover.png');
  assert.equal(scope, 'media');
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope, null], clock.now()), ['media']);

  // Fresh grant: not due before the renewal deadline (300 s - 60 s lead).
  session.absorb(
    { token: 'mt-1', prefix: 'media', expiresAt: clock.now() + 300_000 },
    clock.now(),
  );
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope], clock.now()), []);
  clock.advance(239_000);
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope], clock.now()), []);
  // Timers were frozen for 10 minutes; the deadline passed while backgrounded.
  clock.advance(600_000);
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope], clock.now()), ['media']);

  // A refused scope is not retried on every foreground; `retry()` clears it.
  session.refuse('media');
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope], clock.now()), []);

  // Static wiring: the hook must listen to AppState → active and use the pure ruler.
  const hook = source('src/components/media/useMediaSource.ts');
  assert.match(hook, /AppState\.addEventListener\('change'/);
  assert.match(hook, /dueRenewalScopes\(session, \[scope\], Date\.now\(\)\)/);
  assert.match(hook, /subscription\?\.remove\?\.\(\)/);
});
