#!/usr/bin/env node
/**
 * Image uploads (docs/UPLOADS.md) — pure rules, no device.
 *
 *   node apps/mobile/scripts/upload.test.mjs
 *
 * The composer's decisions (which MIME is accepted, which limits apply, what an
 * attachment object looks like, what to do with a data-URI prefix) live in four
 * dependency-free modules under `src/uploads`. This test compiles them with the
 * workspace `tsc` and drives them directly — the same code the hook runs inside
 * the app:
 *
 *   1. MIME whitelist (PNG/JPEG/WebP/GIF only, `; charset=` tolerated, SVG and
 *      HEIC refused);
 *   2. both size caps: direct 4 × 10 MiB, relay 2 × 1.5 MiB;
 *   3. the attachment object fields the service stores and the bubble paints;
 *   4. base64 never keeps a `data:image/…;base64,` prefix;
 *   5. an over-limit image is an explicit `too_large`, never a silent drop;
 *   6. the image count cap is enforced per transport, and a captured photo
 *      spends a slot from the same budget as a picked file (`remainingSlots`);
 *   7. `id` and `data` are mutually exclusive, and the render URL is private;
 *   8. the camera gate refuses demo / full / denied in that order, and the
 *      capture path reuses the pick path instead of copying the upload code;
 *   9. a relay connection holding an id-only attachment (uploaded over a direct
 *      connection, e.g. the desktop web) asks for
 *      `GET /api/uploads/{id}/preview`, caches the data URI by id, joins
 *      concurrent loads and retries after a failure (chip fallback).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-upload-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/uploads/limits.ts'),
    path.join(appRoot, 'src/uploads/attachment.ts'),
    path.join(appRoot, 'src/uploads/plan.ts'),
    path.join(appRoot, 'src/uploads/render.ts'),
    path.join(appRoot, 'src/uploads/preview.ts'),
    path.join(appRoot, 'src/uploads/camera.ts'),
    '--ignoreConfig',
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
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const limits = require(path.join(outDir, 'uploads/limits.js'));
const attachment = require(path.join(outDir, 'uploads/attachment.js'));
const plan = require(path.join(outDir, 'uploads/plan.js'));
const render = require(path.join(outDir, 'uploads/render.js'));
const preview = require(path.join(outDir, 'uploads/preview.js'));
const camera = require(path.join(outDir, 'uploads/camera.js'));

const MiB = 1024 * 1024;

/* ---------------------------------------------------------------- MIME ---- */

test('MIME whitelist: the four accepted types (and only those)', () => {
  for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    assert.equal(limits.isSupportedMime(mime), true, mime);
  }
  // Contract: a parameter suffix is ignored, case is folded.
  assert.equal(limits.isSupportedMime('Image/PNG; charset=binary'), true);
  assert.equal(limits.normalizeMime('IMAGE/JPEG ; q=1'), 'image/jpeg');
  // SVG is rejected on purpose (scriptable); HEIC is not in the contract.
  for (const mime of ['image/svg+xml', 'image/heic', 'image/heif', 'application/pdf', '', null]) {
    assert.equal(limits.isSupportedMime(mime), false, String(mime));
  }
});

test('extension and MIME-from-name helpers', () => {
  assert.equal(limits.extensionForMime('image/jpeg'), 'jpg');
  assert.equal(limits.extensionForMime('image/png'), 'png');
  assert.equal(limits.extensionForMime('image/heic'), 'jpg');
  assert.equal(limits.mimeForName('IMG_0001.HEIC'), 'image/heic');
  assert.equal(limits.mimeForName('shot.PNG'), 'image/png');
  assert.equal(limits.mimeForName('noext'), '');
});

/* --------------------------------------------------------------- limits ---- */

test('limits: direct 4 × 10 MiB, relay 2 × 1.5 MiB', () => {
  assert.deepEqual(limits.DIRECT_LIMITS, { maxImages: 4, maxBytes: 10 * MiB });
  assert.deepEqual(limits.RELAY_LIMITS, { maxImages: 2, maxBytes: Math.floor(1.5 * MiB) });
  assert.equal(limits.limitsFor('direct').maxBytes, 10 * MiB);
  assert.equal(limits.limitsFor('relay').maxBytes, 1572864);
  assert.equal(limits.formatBytes(10 * MiB), '10 MiB');
  assert.equal(limits.formatBytes(1.5 * MiB), '1.5 MiB');
  assert.equal(limits.formatBytes(900 * 1024), '900 KiB');
});

test('size caps: the boundary is inclusive, one byte over is too_large', () => {
  assert.equal(limits.checkSize(10 * MiB, 'direct'), null);
  assert.equal(limits.checkSize(10 * MiB + 1, 'direct'), 'too_large');
  assert.equal(limits.checkSize(1.5 * MiB, 'relay'), null);
  assert.equal(limits.checkSize(1572865, 'relay'), 'too_large');
  assert.equal(limits.checkSize(0, 'direct'), 'empty');
});

test('image count cap: per transport, whole batch must fit', () => {
  assert.equal(limits.checkCount(0, 4, 'direct'), null);
  assert.equal(limits.checkCount(0, 5, 'direct'), 'too_many');
  assert.equal(limits.checkCount(3, 1, 'direct'), null);
  assert.equal(limits.checkCount(4, 1, 'direct'), 'too_many');
  assert.equal(limits.checkCount(0, 2, 'relay'), null);
  assert.equal(limits.checkCount(1, 2, 'relay'), 'too_many');
  assert.equal(limits.checkCount(0, 0, 'direct'), 'empty');
});

/* ----------------------------------------------------------- attachment ---- */

test('direct attachment object: exactly the frozen fields', () => {
  const result = {
    id: 'up_1a2b3c4d5e6f7a8b9c0d1e2f',
    name: 'shot.png',
    mime: 'image/png',
    size: 123456,
    sha256: 'a'.repeat(64),
    width: 1280,
    height: 800,
  };
  const built = attachment.directAttachment(result);
  assert.deepEqual(built, {
    type: 'image',
    id: 'up_1a2b3c4d5e6f7a8b9c0d1e2f',
    name: 'shot.png',
    mime: 'image/png',
    size: 123456,
    sha256: 'a'.repeat(64),
    width: 1280,
    height: 800,
  });
  // No base64 on the direct shape: `id` wins and `data` must not appear.
  assert.equal('data' in built, false);
  // Optional dimensions are omitted, not serialized as null.
  const withoutSize = attachment.directAttachment({
    id: 'up_x',
    name: 'x.png',
    mime: 'image/png',
    size: 10,
    sha256: 'b'.repeat(64),
  });
  assert.equal('width' in withoutSize, false);
  assert.equal('height' in withoutSize, false);
});

test('relay attachment object: base64 only, no id', () => {
  const built = attachment.relayAttachment({
    name: 'shot.png',
    mime: 'image/png',
    size: 1234,
    data: 'iVBORw0KGgo=',
  });
  assert.deepEqual(built, {
    type: 'image',
    name: 'shot.png',
    mime: 'image/png',
    size: 1234,
    data: 'iVBORw0KGgo=',
  });
  assert.equal('id' in built, false);
});

test('base64: data-URI prefix is stripped, bare payload passes through', () => {
  assert.equal(attachment.stripDataUri('data:image/png;base64,AAAA'), 'AAAA');
  assert.equal(attachment.stripDataUri('data:image/jpeg;base64,/9j/4AAQ'), '/9j/4AAQ');
  assert.equal(attachment.stripDataUri('  AAAA  '), 'AAAA');
  assert.equal(attachment.stripDataUri(''), '');
  const built = attachment.relayAttachment({
    name: 'a.png',
    mime: 'image/png',
    size: 3,
    data: 'data:image/png;base64,AAAA',
  });
  assert.equal(built.data, 'AAAA');
});

test('id/data are mutually exclusive in a prompt attachment', () => {
  const direct = {
    type: 'image',
    id: 'up_abc',
    name: 'a.png',
    mime: 'image/png',
    size: 1,
    sha256: 'c'.repeat(64),
  };
  const relay = { type: 'image', name: 'a.png', mime: 'image/png', size: 1, data: 'AAAA' };
  assert.equal(attachment.isValidAttachment(direct), true);
  assert.equal(attachment.isValidAttachment(relay), true);
  assert.equal(attachment.isValidAttachment({ ...direct, data: 'AAAA' }), false);
  assert.equal(attachment.isValidAttachment({ ...relay, id: 'up_abc' }), false);
  assert.equal(attachment.isValidAttachment({ ...relay, mime: 'image/svg+xml' }), false);
  assert.equal(attachment.isValidAttachment(null), false);
});

test('file names keep the extension of their MIME', () => {
  assert.equal(attachment.withExtension('IMG_0001.HEIC', 'image/jpeg'), 'IMG_0001.jpg');
  assert.equal(attachment.withExtension('shot', 'image/png'), 'shot.png');
  assert.equal(attachment.fileNameFromUri('file:///tmp/a/My%20Shot.jpg'), 'My Shot.jpg');
  assert.equal(attachment.fileNameFromUri('', 'image.jpg'), 'image.jpg');
});

/* --------------------------------------------------------------- prepare ---- */

test('prepare mode: keep originals on direct, always compress on relay', () => {
  assert.equal(plan.prepareModeFor({ mime: 'image/png', size: 2 * MiB }, 'direct'), 'original');
  // Unsupported MIME → JPEG transcode.
  assert.equal(plan.prepareModeFor({ mime: 'image/heic', size: 2 * MiB }, 'direct'), 'transcode');
  // Over 10 MiB → re-encode too.
  assert.equal(plan.prepareModeFor({ mime: 'image/png', size: 11 * MiB }, 'direct'), 'transcode');
  // Relay never sends original bytes.
  assert.equal(plan.prepareModeFor({ mime: 'image/png', size: 100 }, 'relay'), 'compress');
});

test('compression ladder shrinks and ends with a quality-only rung', () => {
  const tight = plan.compressionLadder(4000, 3000, 1.5 * MiB);
  assert.ok(tight.length >= 3);
  assert.equal(tight.at(-1).maxEdge, null);
  assert.equal(tight.at(-1).quality, 0.4);
  for (const step of tight) {
    assert.ok(step.quality > 0 && step.quality <= 1);
  }
  const edges = tight.map((step) => step.maxEdge).filter((edge) => edge !== null);
  // Non-increasing: every resize is at most as wide as the previous one.
  for (let i = 1; i < edges.length; i += 1) assert.ok(edges[i] <= edges[i - 1]);
  // A small image is never upscaled.
  const small = plan.compressionLadder(320, 200, 1.5 * MiB);
  assert.ok(small.every((step) => step.maxEdge === null || step.maxEdge <= 320));
});

/* ---------------------------------------------------------------- render ---- */

test('direct render URL carries no credential, relay renders inline base64', () => {
  // T1056: this used to pin `?token=tok%2Fen%2B1` into the URL — the daemon
  // bearer written into a string the device does not own (cache key, proxy log,
  // player log). The route authenticates the header now.
  assert.equal(
    render.directImageUrl('http://127.0.0.1:4096/', 'up_abc'),
    'http://127.0.0.1:4096/api/uploads/up_abc',
  );
  assert.doesNotMatch(
    render.directImageUrl('http://127.0.0.1:4096', 'up_abc'),
    /[?&]token=/,
    'the daemon bearer must never enter an uploads URL',
  );
  assert.equal(
    render.uploadsUrl('http://h:1/', 'my shot.png'),
    'http://h:1/api/uploads?name=my%20shot.png',
  );

  const directState = {
    type: 'image',
    id: 'up_abc',
    name: 'a.png',
    mime: 'image/png',
    size: 10,
    sha256: 'd'.repeat(64),
    width: 40,
    height: 20,
  };
  const directSource = render.imageSourceFor(directState, {
    mode: 'direct',
    baseUrl: 'http://h:1',
    token: 't',
  });
  assert.deepEqual(directSource, {
    uri: 'http://h:1/api/uploads/up_abc',
    headers: { Authorization: 'Bearer t' },
    width: 40,
    height: 20,
  });
  assert.doesNotMatch(directSource.uri, /[?&]token=/);
  // A relay connection cannot resolve an id-only attachment.
  assert.equal(render.imageSourceFor(directState, { mode: 'relay' }), null);

  const relayState = { type: 'image', name: 'a.png', mime: 'image/png', size: 3, data: 'AAAA' };
  assert.deepEqual(render.imageSourceFor(relayState, { mode: 'relay' }), {
    uri: 'data:image/png;base64,AAAA',
    width: null,
    height: null,
  });
  // Not an image, nothing to paint.
  assert.equal(render.imageSourceFor({ type: 'file', name: 'a.txt' }, null), null);
});

/**
 * The cache question T1056 asks: does moving the credential into the header make
 * the image URL churn? RN keys its image cache off the URL (plus size/scale), so
 * a URL that changes when the token rotates re-downloads. The URL here is
 * token-free, i.e. **stable**, and 8 re-renders of the same attachment (with the
 * bearer rotating underneath) resolve to one identical URL: one cache entry,
 * not eight downloads.
 */
test('render: one attachment re-rendered 8× keeps one URL (no cache churn)', () => {
  const state = {
    type: 'image',
    id: 'up_abc',
    name: 'a.png',
    mime: 'image/png',
    size: 10,
    sha256: 'd'.repeat(64),
    width: 40,
    height: 20,
  };
  const seen = new Set();
  for (let i = 0; i < 8; i += 1) {
    const source = render.imageSourceFor(state, {
      mode: 'direct',
      baseUrl: 'http://h:1',
      token: `rotating-${i}`,
    });
    assert.doesNotMatch(source.uri, /[?&]token=/);
    seen.add(source.uri);
  }
  // Eight renders, one URL — so the native cache key never changes.
  assert.deepEqual([...seen], ['http://h:1/api/uploads/up_abc']);
});

/* ---------------------------------------------------------------- camera ---- */

test('camera: one budget for both entries — a photo spends the same slot', () => {
  // Direct transport: 4 images per prompt, no matter where they came from.
  assert.equal(limits.remainingSlots(0, 'direct'), 4);
  assert.equal(limits.remainingSlots(3, 'direct'), 1);
  assert.equal(limits.remainingSlots(4, 'direct'), 0);
  // Never negative, and junk input counts as zero taken (the composer passes a
  // plain `items.length`, but a NaN must not open an unbounded gate).
  assert.equal(limits.remainingSlots(9, 'direct'), 0);
  assert.equal(limits.remainingSlots(Number.NaN, 'direct'), 4);
  assert.equal(limits.remainingSlots(-2, 'direct'), 4);
  // Relay is 2 images.
  assert.equal(limits.remainingSlots(1, 'relay'), 1);
  assert.equal(limits.remainingSlots(2, 'relay'), 0);

  // Three picks then a photo: the photo is refused by the same verdict the
  // library batch would get — this is the "shared remaining" invariant.
  const afterThreePicks = limits.remainingSlots(3, 'direct');
  assert.equal(camera.cameraGate({ unavailable: false, remaining: afterThreePicks, granted: true }), null);
  const afterPhoto = 3 + 1;
  assert.equal(limits.remainingSlots(afterPhoto, 'direct'), 0);
  assert.equal(
    camera.cameraGate({ unavailable: false, remaining: limits.remainingSlots(afterPhoto, 'direct'), granted: true }),
    'too_many',
  );
  assert.equal(limits.checkCount(afterPhoto, 1, 'direct'), 'too_many');
});

test('camera: permission refused is its own reason, not a silent no-op', () => {
  assert.equal(camera.cameraGate({ unavailable: false, remaining: 4, granted: false }), 'permission');
  assert.equal(camera.cameraGate({ unavailable: false, remaining: 4, granted: true }), null);
  // No permission API on the platform: the capture decides (library path's
  // `catch` behaves the same way).
  assert.equal(camera.cameraGate({ unavailable: false, remaining: 4, granted: null }), null);
  // A non-finite remaining value must not slip through as "allowed".
  assert.equal(camera.cameraGate({ unavailable: false, remaining: Number.NaN, granted: true }), 'too_many');
});

test('camera: refusals are ordered demo → budget → permission', () => {
  const blocked = { unavailable: true, remaining: 0, granted: false };
  assert.equal(camera.cameraGate(blocked), 'unavailable');
  assert.equal(camera.cameraGate({ ...blocked, unavailable: false }), 'too_many');
  assert.equal(camera.cameraGate({ ...blocked, unavailable: false, remaining: 2 }), 'permission');
});

test('camera: the hook reuses the pick chain instead of a second upload path', () => {
  const hook = readFileSync(path.join(appRoot, 'src/uploads/useImageAttachments.ts'), 'utf8');
  const capture = hook.slice(hook.indexOf('const takePhoto ='));
  assert.ok(capture.length > 0, 'takePhoto must exist');
  // The capture feeds the same `enqueue(pickedFromAsset(asset))` chain…
  assert.match(capture, /enqueue\(pickedFromAsset\(asset\)\)/);
  // …and owns no upload/prepare code of its own.
  assert.equal(/uploadImageDirect|prepareImage\(|compressUnder|transcodeToJpeg/.test(capture), false);
  // The picker call is the camera one, single-image semantics.
  assert.match(capture, /ImagePicker\.launchCameraAsync\(/);
  // The pick path reads the shared slot math too.
  assert.match(hook, /remainingSlots\(itemsRef\.current\.length, transport\)/);
});

test('camera: the ＋ menu offers both entries and quotes the shared limit', () => {
  const menu = readFileSync(path.join(appRoot, 'src/components/AttachMenu.tsx'), 'utf8');
  for (const key of ['mobile.upload.library', 'mobile.upload.camera']) {
    assert.ok(menu.includes(`t('${key}')`), `missing ${key}`);
  }
  assert.ok(menu.includes("t('mobile.upload.cameraHint'"), 'the camera row must quote the limit');
  const screen = readFileSync(path.join(appRoot, 'src/screens/ChatScreen.tsx'), 'utf8');
  assert.match(screen, /void uploads\.takePhoto\(\)/);
  assert.match(screen, /void uploads\.pick\(\)/);
});

/* --------------------------------------------- relay preview (id-only image) */

const ID_ONLY = {
  type: 'image',
  id: 'up_31722e06d8423198681408a8',
  name: 'screenshot.png',
  mime: 'image/png',
  size: 2336114,
  sha256: 'e'.repeat(64),
  width: 1280,
  height: 800,
};
const INLINE = { type: 'image', name: 'a.png', mime: 'image/png', size: 3, data: 'AAAA' };
const RELAY = { mode: 'relay' };
const DIRECT = { mode: 'direct', baseUrl: 'http://h:1', token: 't' };

test('preview: only a relay connection + id-only attachment asks the daemon', () => {
  // The reported case: desktop direct upload (id only) opened on a relay phone.
  assert.equal(render.needsUploadPreview(ID_ONLY, RELAY), true);
  // Existing paths are untouched: direct fetches the raw URL with a header,
  // inline data paints synchronously, nothing fires without a connection.
  assert.equal(render.needsUploadPreview(ID_ONLY, DIRECT), false);
  assert.equal(render.needsUploadPreview(INLINE, RELAY), false);
  assert.equal(render.needsUploadPreview(INLINE, DIRECT), false);
  assert.equal(render.needsUploadPreview(ID_ONLY, null), false);
  assert.equal(render.needsUploadPreview(ID_ONLY, { mode: 'demo' }), false);
  assert.equal(render.needsUploadPreview({ type: 'file', name: 'a.txt' }, RELAY), false);
  assert.equal(render.needsUploadPreview(null, RELAY), false);
  // And the sync source helper still refuses relay+id (the component does the
  // async preview fetch instead of changing `imageSourceFor`).
  assert.equal(render.imageSourceFor(ID_ONLY, RELAY), null);
  assert.equal(
    render.imageSourceFor(ID_ONLY, DIRECT).uri,
    'http://h:1/api/uploads/up_31722e06d8423198681408a8',
  );
  assert.equal(render.imageSourceFor(INLINE, RELAY).uri, 'data:image/png;base64,AAAA');
});

test('preview: data URI is built from the preview body, junk is refused', () => {
  assert.equal(
    preview.previewDataUri({ mime: 'image/png', encoding: 'base64', content: 'iVBORw0KGgo=' }),
    'data:image/png;base64,iVBORw0KGgo=',
  );
  // MIME is normalised (case / parameters) like everywhere else in uploads.
  assert.equal(
    preview.previewDataUri({ mime: 'IMAGE/JPEG; q=1', encoding: 'base64', content: 'AAAA' }),
    'data:image/jpeg;base64,AAAA',
  );
  // Only the four raster types: SVG stays refused, unknown MIME refused.
  assert.equal(
    preview.previewDataUri({ mime: 'image/svg+xml', encoding: 'base64', content: 'AAAA' }),
    null,
  );
  assert.equal(
    preview.previewDataUri({ mime: 'text/html', encoding: 'base64', content: 'AAAA' }),
    null,
  );
  // Wrong encoding / missing body / empty content are not a preview.
  assert.equal(
    preview.previewDataUri({ mime: 'image/png', encoding: 'utf8', content: 'AAAA' }),
    null,
  );
  assert.equal(
    preview.previewDataUri({ mime: 'image/png', encoding: 'base64', content: '' }),
    null,
  );
  assert.equal(
    preview.previewDataUri({ mime: 'image/png', encoding: 'base64', content: '   ' }),
    null,
  );
  assert.equal(preview.previewDataUri(null), null);
  assert.equal(preview.previewDataUri(undefined), null);
});

test('preview: one request per id, failures are not cached and can retry', async () => {
  preview.resetPreviewCache();
  let calls = 0;
  const fetcher = async (id) => {
    calls += 1;
    assert.equal(id, 'up_31722e06d8423198681408a8');
    return { mime: 'image/png', encoding: 'base64', content: 'iVBORw0KGgo=' };
  };
  const first = await preview.loadPreviewUri(ID_ONLY.id, fetcher);
  assert.equal(first, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(calls, 1);
  assert.equal(preview.cachedPreviewUri(ID_ONLY.id), first);

  // A remount / session switch reads the cache: the fetcher is not called again.
  const second = await preview.loadPreviewUri(ID_ONLY.id, fetcher);
  assert.equal(second, first);
  assert.equal(calls, 1);

  // Two concurrent mounts join the one in-flight request.
  preview.resetPreviewCache();
  calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const slow = async () => {
    calls += 1;
    await gate;
    return { mime: 'image/jpeg', encoding: 'base64', content: 'AAAA' };
  };
  const [a, b] = [preview.loadPreviewUri('up_same', slow), preview.loadPreviewUri('up_same', slow)];
  assert.equal(calls, 1, 'concurrent loads share one request');
  release();
  assert.deepEqual(await Promise.all([a, b]), [
    'data:image/jpeg;base64,AAAA',
    'data:image/jpeg;base64,AAAA',
  ]);
  assert.equal(calls, 1);

  // Failure (rejected fetch, or a non-preview body) → null, never cached, so
  // the next mount retries; the cache stays empty for that id.
  preview.resetPreviewCache();
  calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) throw new Error('network down');
    return { mime: 'image/png', encoding: 'base64', content: 'AAAA' };
  };
  assert.equal(await preview.loadPreviewUri('up_flaky', flaky), null);
  assert.equal(preview.cachedPreviewUri('up_flaky'), null);
  assert.equal(await preview.loadPreviewUri('up_flaky', flaky), 'data:image/png;base64,AAAA');
  assert.equal(calls, 2);

  // Malformed body / an old daemon (SDK null) → null, not cached.
  assert.equal(
    await preview.loadPreviewUri('up_old', async () => ({ mime: 'image/png', content: '' })),
    null,
  );
  assert.equal(preview.cachedPreviewUri('up_old'), null);
  assert.equal(await preview.loadPreviewUri('up_null', async () => null), null);
});

test('preview: the cache is bounded and a sync throw cannot poison the in-flight map', async () => {
  preview.resetPreviewCache();
  for (let i = 0; i < preview.MAX_PREVIEW_CACHE + 2; i += 1) {
    const uri = await preview.loadPreviewUri(`up_${i}`, async () => ({
      mime: 'image/png',
      encoding: 'base64',
      content: 'AAAA',
    }));
    assert.equal(uri, 'data:image/png;base64,AAAA');
  }
  // Oldest two evicted, newest kept: the cache never grows without bound.
  assert.equal(preview.cachedPreviewUri('up_0'), null);
  assert.equal(preview.cachedPreviewUri('up_1'), null);
  assert.equal(
    preview.cachedPreviewUri(`up_${preview.MAX_PREVIEW_CACHE + 1}`),
    'data:image/png;base64,AAAA',
  );

  // A fetcher that throws synchronously resolves to null and leaves no stale
  // in-flight entry behind: a retry reaches the fetcher again.
  preview.resetPreviewCache();
  let calls = 0;
  const syncThrow = () => {
    calls += 1;
    if (calls === 1) throw new Error('sync boom');
    return Promise.resolve({ mime: 'image/png', encoding: 'base64', content: 'AAAA' });
  };
  assert.equal(await preview.loadPreviewUri('up_sync', syncThrow), null);
  assert.equal(await preview.loadPreviewUri('up_sync', syncThrow), 'data:image/png;base64,AAAA');
  assert.equal(calls, 2);
});

test('preview: AttachmentImage wires the relay preview without touching the other paths', () => {
  const component = readFileSync(path.join(appRoot, 'src/components/AttachmentImage.tsx'), 'utf8');
  // The async fetch exists only for the relay + id-only case…
  assert.match(component, /needsUploadPreview\(state, connection\)/);
  assert.match(component, /loadPreviewUri\(previewId, \(id\) => api\.uploadPreview\(id\)\)/);
  assert.match(component, /cachedPreviewUri\(previewId\)/);
  // …and the paint path still prefers the sync source (direct URL / inline
  // data), falling back to the preview data URI while loading or on failure
  // it stays null → the filename chip.
  assert.match(component, /const resolved = source \?\? previewSource/);
  assert.match(component, /uri: resolved\.uri, headers: resolved\.headers/);
  assert.match(component, /if \(!resolved\) \{/);
  // The cache is keyed by id in the same tick as the state change: no fetch
  // when a cached URI is already there.
  assert.match(component, /const cached = cachedPreviewUri\(previewId\);/);
});
