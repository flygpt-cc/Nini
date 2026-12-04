#!/usr/bin/env node
/**
 * Image upload rules (pure, no browser).
 *
 *   node apps/web/scripts/upload.test.mjs
 *
 * `src/lib/upload.ts` has no DOM imports for the parts tested here, so node's
 * type stripping loads it directly. Pinned:
 *
 *   1. only PNG / JPEG / WebP / GIF pass; SVG and unknown types are rejected;
 *   2. direct mode and relay mode have different size/count budgets;
 *   3. the prompt attachment for direct mode carries `id`, relay carries
 *      `data` (base64) and never both;
 *   4. an empty text is still sendable when an attachment is present;
 *   5. `attachmentImageSrc` builds the right URL / data-URI and nothing else.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const {
  IMAGE_MIME_TYPES,
  MAX_DIRECT_IMAGES,
  MAX_RELAY_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_RELAY_IMAGE_BYTES,
  UPLOAD_ERROR_MESSAGE,
  attachmentImageSrc,
  base64ToBytes,
  buildDirectAttachment,
  buildRelayAttachment,
  canSendPrompt,
  fileFromDesktopImage,
  formatBytes,
  imageNameFromPath,
  isImageMime,
  isImagePath,
  normalizeImageMime,
  splitImagePaths,
  validateImageFile,
} = await import(pathToFileURL(path.join(libDir, 'upload.ts')).href);

const png = { name: 'shot.png', mime: 'image/png', size: 12345 };
const allowed = (mode, count = 0, candidate = png) => validateImageFile(candidate, { mode, count });

test('accepts exactly PNG / JPEG / WebP / GIF', () => {
  assert.deepEqual([...IMAGE_MIME_TYPES], ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  for (const mime of IMAGE_MIME_TYPES) {
    assert.equal(allowed('direct', 0, { name: 'a', mime, size: 100 }).ok, true, mime);
  }
  assert.deepEqual(allowed('direct', 0, { name: 'x.svg', mime: 'image/svg+xml', size: 100 }), {
    ok: false,
    code: 'bad_type',
  });
  assert.deepEqual(allowed('direct', 0, { name: 'x.txt', mime: 'text/plain', size: 100 }), {
    ok: false,
    code: 'bad_type',
  });
});

test('derives a mime from the extension when the browser reports none', () => {
  assert.equal(normalizeImageMime('photo.JPG', ''), 'image/jpeg');
  assert.equal(normalizeImageMime('a.png', 'application/octet-stream'), 'image/png');
  assert.equal(normalizeImageMime('icon.svg', ''), '', 'svg has no allow-listed mime');
  assert.equal(normalizeImageMime('icon.svg', 'image/svg+xml'), 'image/svg+xml');
  assert.equal(normalizeImageMime('a.png', 'image/png'), 'image/png');
  assert.equal(isImageMime('IMAGE/WEBP'), true);
  assert.equal(isImageMime('image/svg+xml'), false);
});

test('direct mode allows 4 images up to 10 MiB each', () => {
  assert.equal(MAX_DIRECT_IMAGES, 4);
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
  assert.equal(allowed('direct', 3).ok, true);
  assert.deepEqual(allowed('direct', 4), { ok: false, code: 'too_many' });
  assert.equal(
    validateImageFile(
      { name: 'a.png', mime: 'image/png', size: MAX_IMAGE_BYTES },
      { mode: 'direct', count: 0 },
    ).ok,
    true,
    'exactly 10 MiB is allowed',
  );
  assert.deepEqual(
    validateImageFile(
      { name: 'a.png', mime: 'image/png', size: MAX_IMAGE_BYTES + 1 },
      { mode: 'direct', count: 0 },
    ),
    { ok: false, code: 'too_large' },
  );
});

test('relay mode caps at 1.5 MiB per image and 2 images', () => {
  assert.equal(MAX_RELAY_IMAGES, 2);
  assert.equal(MAX_RELAY_IMAGE_BYTES, 1.5 * 1024 * 1024);
  assert.equal(allowed('relay', 1).ok, true);
  assert.deepEqual(allowed('relay', 2), { ok: false, code: 'too_many_relay' });
  assert.equal(
    validateImageFile(
      { name: 'a.png', mime: 'image/png', size: MAX_RELAY_IMAGE_BYTES },
      { mode: 'relay', count: 0 },
    ).ok,
    true,
  );
  assert.deepEqual(
    validateImageFile(
      { name: 'a.png', mime: 'image/png', size: MAX_RELAY_IMAGE_BYTES + 1 },
      { mode: 'relay', count: 0 },
    ),
    { ok: false, code: 'too_large_relay' },
  );
});

test('direct attachment carries id + sha and no base64', () => {
  const attachment = buildDirectAttachment(
    {
      id: 'up_abc',
      name: 'shot.png',
      mime: 'image/png',
      size: 12345,
      sha256: 'deadbeef',
      width: 800,
      height: 600,
    },
    png,
  );
  assert.deepEqual(attachment, {
    type: 'image',
    id: 'up_abc',
    name: 'shot.png',
    mime: 'image/png',
    size: 12345,
    sha256: 'deadbeef',
    width: 800,
    height: 600,
  });
  assert.equal('data' in attachment, false, 'direct attachments never inline bytes');
});

test('relay attachment carries base64 data and no id', () => {
  const attachment = buildRelayAttachment({
    name: 'shot.png',
    mime: 'image/png',
    size: 12,
    data: 'aGVsbG8=',
    width: 10,
    height: 20,
  });
  assert.deepEqual(attachment, {
    type: 'image',
    name: 'shot.png',
    mime: 'image/png',
    size: 12,
    data: 'aGVsbG8=',
    width: 10,
    height: 20,
  });
  assert.equal('id' in attachment, false, 'relay attachments never reference a route');
});

test('an image-only prompt is sendable', () => {
  // The store used to trim the text first; this is the rule it must follow.
  assert.equal(canSendPrompt('', []), false);
  assert.equal(canSendPrompt('   ', []), false);
  assert.equal(canSendPrompt('hello', []), true);
  assert.equal(canSendPrompt('', [{ type: 'image', name: 'a', mime: 'image/png', size: 1 }]), true);
  assert.equal(canSendPrompt('  ', [buildRelayAttachment({ ...png, data: 'AA==' })]), true);
});

test('transcript src: direct route vs relay data URI', () => {
  assert.equal(
    attachmentImageSrc(
      { id: 'up_abc', mime: 'image/png' },
      { baseUrl: 'http://127.0.0.1:4096', token: 't0k' },
    ),
    'http://127.0.0.1:4096/api/uploads/up_abc?token=t0k',
  );
  assert.equal(
    attachmentImageSrc({ id: 'up_abc', mime: 'image/png' }, { baseUrl: '', token: 't0k' }),
    '/api/uploads/up_abc?token=t0k',
  );
  assert.equal(
    attachmentImageSrc(
      { data: 'aGVsbG8=', mime: 'image/gif' },
      { baseUrl: 'http://x', token: 't' },
    ),
    'data:image/gif;base64,aGVsbG8=',
  );
  assert.equal(
    attachmentImageSrc({ id: 'f1', mime: 'text/plain' }, { baseUrl: '', token: '' }),
    null,
  );
  assert.equal(attachmentImageSrc({ mime: 'image/png' }, { baseUrl: '', token: '' }), null);
  assert.equal(attachmentImageSrc(null, { baseUrl: '', token: '' }), null);
});

test('every upload error has a copy key', () => {
  for (const code of ['bad_type', 'too_large', 'too_large_relay', 'too_many', 'too_many_relay']) {
    assert.match(UPLOAD_ERROR_MESSAGE[code], /^composer\.attach\./);
  }
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(11 * 1024 * 1024), '11 MiB');
});

test('desktop paths split into images for upload and the rest for @path', () => {
  const { images, others } = splitImagePaths([
    '/Users/me/Desktop/Screen Shot 2026-12-04 at 10.00.00.png',
    '/Users/me/proj/README.md',
    'C:\\shots\\cap.JPG',
    '/Users/me/proj',
    '/Users/me/x.webp',
    '/Users/me/x.svg',
  ]);
  assert.deepEqual(images, [
    '/Users/me/Desktop/Screen Shot 2026-12-04 at 10.00.00.png',
    'C:\\shots\\cap.JPG',
    '/Users/me/x.webp',
  ]);
  assert.deepEqual(others, ['/Users/me/proj/README.md', '/Users/me/proj', '/Users/me/x.svg']);
  assert.equal(imageNameFromPath('/a/b/shot.png'), 'shot.png');
  assert.equal(imageNameFromPath('C:\\a\\b\\shot.png'), 'shot.png');
  assert.equal(imageNameFromPath('shot.png'), 'shot.png');
  assert.equal(isImagePath('/a/b/shot.GIF'), true);
  assert.equal(isImagePath('/a/b/shot.tiff'), false);
  assert.equal(isImagePath('/a/b/x.constructor'), false, 'a prototype key is not an extension');
});

test('a desktop payload becomes a File with the same bytes', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual([...base64ToBytes('iVBORw0KGgo=')], [...bytes]);
  const file = fileFromDesktopImage({
    name: 'clipboard.png',
    mime: 'image/png',
    size: bytes.length,
    base64: 'iVBORw0KGgo=',
  });
  assert.equal(file.name, 'clipboard.png');
  assert.equal(file.type, 'image/png');
  assert.equal(file.size, bytes.length);
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [...bytes]);
});

test('an over-cap desktop payload has no bytes but keeps its honest size', () => {
  const payload = { name: 'huge.png', mime: 'image/png', size: 42 * 1024 * 1024, base64: '' };
  // The composer validates `payload.size` before calling `fileFromDesktopImage`.
  assert.deepEqual(validateImageFile(payload, { mode: 'direct', count: 0 }), {
    ok: false,
    code: 'too_large',
  });
  assert.deepEqual(validateImageFile(payload, { mode: 'relay', count: 0 }), {
    ok: false,
    code: 'too_large_relay',
  });
  const file = fileFromDesktopImage(payload);
  assert.equal(file.size, 0, 'empty base64 means the composer must not have staged it');
});
