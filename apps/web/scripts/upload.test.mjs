#!/usr/bin/env node
/**
 * Image upload rules (pure, no browser).
 *
 *   node apps/web/scripts/upload.test.mjs
 *
 * NOT the browser E2E of the same name (T1092): `e2e-upload.mjs` drives the real
 * composer + `/api/uploads` in headless Chrome (lazy images, earlier-page
 * paging); this file only checks the pure `src/lib/upload.ts` rules in node.
 *
 * `src/lib/upload.ts` has no DOM imports for the parts tested here, so node's
 * type stripping loads it directly. Pinned:
 *
 *   1. only PNG / JPEG / WebP / GIF pass; SVG and unknown types are rejected;
 *   2. direct mode and relay mode have different size/count budgets;
 *   3. the prompt attachment for direct mode carries `id`, relay carries
 *      `data` (base64) and never both;
 *   4. an empty text is still sendable when an attachment is present;
 *   5. `attachmentImageSrc` builds a URL with **no credential** / a data-URI,
 *      and `loadAttachmentImage` fetches the bytes with a bearer header, one
 *      request per image (T1056).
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
  clearAttachmentImageCache,
  fileFromDesktopImage,
  formatBytes,
  imageNameFromPath,
  isImageMime,
  isImagePath,
  isInlineAttachmentSrc,
  loadAttachmentImage,
  normalizeImageMime,
  releaseAttachmentImage,
  retainAttachmentImage,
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
  // T1056: this used to pin `?token=t0k` into the URL. The daemon bearer now
  // travels in the request header (`loadAttachmentImage`), so the URL the DOM
  // sees carries no credential at all.
  const direct = attachmentImageSrc(
    { id: 'up_abc', mime: 'image/png' },
    { baseUrl: 'http://127.0.0.1:4096' },
  );
  assert.equal(direct, 'http://127.0.0.1:4096/api/uploads/up_abc');
  assert.doesNotMatch(direct, /[?&]token=/, 'the daemon bearer never enters the URL');
  assert.equal(
    attachmentImageSrc({ id: 'up_abc', mime: 'image/png' }, { baseUrl: '' }),
    '/api/uploads/up_abc',
  );
  // An id is content-addressed, not a path: it is URL-encoded, never traversed.
  assert.equal(
    attachmentImageSrc({ id: 'up_..%2Fsecret', mime: 'image/png' }, { baseUrl: '' }),
    '/api/uploads/up_..%252Fsecret',
  );
  assert.equal(
    attachmentImageSrc({ data: 'aGVsbG8=', mime: 'image/gif' }, { baseUrl: 'http://x' }),
    'data:image/gif;base64,aGVsbG8=',
  );
  assert.equal(isInlineAttachmentSrc('data:image/gif;base64,aGVsbG8='), true);
  assert.equal(isInlineAttachmentSrc('/api/uploads/up_abc'), false);
  assert.equal(attachmentImageSrc({ id: 'f1', mime: 'text/plain' }, { baseUrl: '' }), null);
  assert.equal(attachmentImageSrc({ mime: 'image/png' }, { baseUrl: '' }), null);
  assert.equal(attachmentImageSrc(null, { baseUrl: '' }), null);
});

/**
 * The bytes half: `<img>` cannot send a header, so `loadAttachmentImage` fetches
 * with `Authorization` and hands back a `blob:` URL. These tests count requests,
 * because "one object URL per image" is the whole point — a chat that re-fetches
 * on every re-render is a performance regression even though it is not a
 * functional one.
 */
test('attachment bytes: header in, blob URL out, one request per image', async () => {
  clearAttachmentImageCache();
  const calls = [];
  const env = {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, blob: async () => new Blob(['bytes']) };
    },
    createObjectURL: (blob) => `blob:fake/${calls.length}-${blob.size}`,
  };
  // The URL the component actually hands to the loader (no token, ever).
  const url = attachmentImageSrc(
    { id: 'up_abc', mime: 'image/png' },
    { baseUrl: 'http://127.0.0.1:4096' },
  );

  // Eight renders of the same image (thumbnail up, lightbox open, scroll back…).
  const urls = [];
  for (let i = 0; i < 8; i += 1) urls.push(await loadAttachmentImage(url, 'tok', env));

  assert.equal(calls.length, 1, 'one image, one request');
  assert.equal(new Set(urls).size, 1, 'every caller paints the same object URL');
  assert.equal(calls[0].url, url);
  assert.doesNotMatch(calls[0].url, /[?&]token=/, 'the credential is not in the URL');
  assert.deepEqual(calls[0].init?.headers, { Authorization: 'Bearer tok' });
  assert.equal(calls[0].init?.credentials, 'omit');

  // Two concurrent callers (thumbnail + lightbox mounting together) share one
  // in-flight request, not two.
  clearAttachmentImageCache();
  const concurrent = await Promise.all([
    loadAttachmentImage(url, 'tok', env),
    loadAttachmentImage(url, 'tok', env),
    loadAttachmentImage(url, 'tok', env),
  ]);
  assert.equal(calls.length, 2, 'eight renders + three concurrent callers = two requests');
  assert.equal(new Set(concurrent).size, 1);

  // A different attachment is a different URL, hence its own request.
  await loadAttachmentImage(
    attachmentImageSrc({ id: 'up_def', mime: 'image/png' }, { baseUrl: 'http://127.0.0.1:4096' }),
    'tok',
    env,
  );
  assert.equal(calls.length, 3);
  clearAttachmentImageCache();
});

test('attachment bytes: 401 is unauthorized and is not cached as "broken"', async () => {
  clearAttachmentImageCache();
  let calls = 0;
  const env = {
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 401, blob: async () => new Blob([]) };
    },
    createObjectURL: () => 'blob:never',
  };
  const url = '/api/uploads/up_stale';
  await assert.rejects(loadAttachmentImage(url, 'old', env), (error) => {
    assert.equal(error.code, 'unauthorized');
    return true;
  });
  // The entry was dropped, so a retry with a fresh token really retries.
  await assert.rejects(loadAttachmentImage(url, 'fresh', env));
  assert.equal(calls, 2, 'a failed fetch is not a permanent verdict');

  const offline = {
    fetchImpl: async () => {
      throw new Error('offline');
    },
    createObjectURL: () => 'blob:never',
  };
  await assert.rejects(loadAttachmentImage('/api/uploads/up_off', 'tok', offline), /offline/);
  clearAttachmentImageCache();
});

test('attachment bytes: 100 mounted images leak nothing — create vs revoke is balanced', async () => {
  clearAttachmentImageCache();
  let created = 0;
  let revoked = 0;
  const live = new Set();
  const env = {
    fetchImpl: async () => ({ ok: true, status: 200, blob: async () => new Blob(['bytes']) }),
    createObjectURL: () => {
      created += 1;
      const url = `blob:fake/${created}`;
      live.add(url);
      return url;
    },
    revokeObjectURL: (url) => {
      revoked += 1;
      live.delete(url);
    },
  };
  const urls = Array.from({ length: 100 }, (_, i) => `/api/uploads/up_${i}`);

  // 100 images rendered (each `<img>` retains its URL for as long as it is up).
  for (const url of urls) await retainAttachmentImage(url, 'tok', env);
  assert.equal(created, 100, 'one object URL per image, as before');
  assert.equal(revoked, 0, 'nothing is revoked while the transcript is on screen');

  // Session switch: every `<img>` unmounts and releases.
  for (const url of urls) releaseAttachmentImage(url, 'tok');

  assert.equal(created, 100);
  assert.equal(revoked, 100 - 48, 'the LRU window keeps 48 warm; the other 52 are revoked');
  assert.equal(live.size, 48, 'live object URLs are bounded by the cache window');
  clearAttachmentImageCache();
  assert.equal(live.size, 0, 'clearing the cache revokes what is left');

  // The pre-T1078 shape had no revoke at all: the same loop would end with 100
  // live object URLs (each one a whole decoded image) and 0 revokes.
});

test('attachment bytes: a URL painted by 60 <img>s is never revoked under them', async () => {
  clearAttachmentImageCache();
  let created = 0;
  let revoked = 0;
  const env = {
    fetchImpl: async () => ({ ok: true, status: 200, blob: async () => new Blob(['bytes']) }),
    createObjectURL: () => `blob:fake/${++created}`,
    revokeObjectURL: () => {
      revoked += 1;
    },
  };
  const urls = Array.from({ length: 60 }, (_, i) => `/api/uploads/up_hot_${i}`);
  // All 60 mount before any of them release: over the 48 limit, all referenced.
  for (const url of urls) await retainAttachmentImage(url, 'tok', env);
  assert.equal(created, 60);
  assert.equal(revoked, 0, 'the cache window must not revoke a picture that is on screen');
  // Release 50; only the unreferenced ones may go, and only down to the window.
  for (const url of urls.slice(0, 50)) releaseAttachmentImage(url, 'tok');
  assert.equal(revoked, 12, '60 entries settle to the 48-entry window');
  for (const url of urls.slice(50)) releaseAttachmentImage(url, 'tok');
  assert.equal(revoked, 12, 'the 10 still-referenced entries stay until they release');
  clearAttachmentImageCache();
});

test('attachment bytes: retain → release → retain reuses the object URL', async () => {
  clearAttachmentImageCache();
  const calls = [];
  const env = {
    fetchImpl: async (url) => {
      calls.push(url);
      return { ok: true, status: 200, blob: async () => new Blob(['bytes']) };
    },
    createObjectURL: () => 'blob:fake/reused',
    revokeObjectURL: () => {},
  };
  const url = '/api/uploads/up_back';
  const first = await retainAttachmentImage(url, 'tok', env);
  releaseAttachmentImage(url, 'tok'); // scrolled away
  const second = await retainAttachmentImage(url, 'tok', env); // scrolled back
  assert.equal(first, second);
  assert.equal(calls.length, 1, 'scrolling back paints the cached URL, no second request');
  clearAttachmentImageCache();
});

test('attachment bytes: bytes that arrive after the cache was cleared are revoked', async () => {
  clearAttachmentImageCache();
  const revoked = [];
  /** @type {(value: { ok: boolean, status: number, blob: () => Promise<Blob> }) => void} */
  let deliver;
  const env = {
    fetchImpl: () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
    createObjectURL: () => 'blob:fake/late',
    revokeObjectURL: (url) => revoked.push(url),
  };
  const pending = loadAttachmentImage('/api/uploads/up_late', 'tok', env);
  // The session that asked for it went away before the bytes landed.
  clearAttachmentImageCache();
  deliver({ ok: true, status: 200, blob: async () => new Blob(['bytes']) });
  await assert.rejects(pending, (error) => error.code === 'dropped');
  assert.deepEqual(revoked, ['blob:fake/late'], 'an untracked object URL is revoked at once');
});

test('attachment bytes: re-mounting a 101-image transcript reuses the 48 warm URLs', async () => {
  clearAttachmentImageCache();
  let created = 0;
  let revoked = 0;
  const gets = new Map();
  const env = {
    fetchImpl: async (url) => {
      gets.set(url, (gets.get(url) ?? 0) + 1);
      return { ok: true, status: 200, blob: async () => new Blob(['bytes']) };
    },
    createObjectURL: () => `blob:fake/${++created}`,
    revokeObjectURL: () => {
      revoked += 1;
    },
  };
  const ids = Array.from({ length: 100 }, (_, i) => `/api/uploads/up_warm_${i}`);
  const mount = async () => {
    for (const id of ids) await retainAttachmentImage(id, 'tok', env);
    // One upload painted by three components: 3 retains, 1 entry.
    for (let n = 0; n < 3; n += 1)
      await retainAttachmentImage('/api/uploads/up_warm_shared', 'tok', env);
  };
  const unmount = () => {
    for (const id of ids) releaseAttachmentImage(id, 'tok');
    for (let n = 0; n < 3; n += 1) releaseAttachmentImage('/api/uploads/up_warm_shared', 'tok');
  };

  await mount();
  assert.equal(created, 101);
  unmount();
  assert.equal(revoked, 53, 'switch away revokes everything past the window');

  await mount();
  assert.equal(created, 154, 'remount downloads only the 53 that left the window');
  assert.equal(
    [...gets.values()].filter((n) => n === 1).length,
    48,
    '48 images paint from the warm cache',
  );
  assert.equal(
    [...gets.values()].filter((n) => n === 2).length,
    53,
    '53 images are downloaded again',
  );
  unmount();
  clearAttachmentImageCache();
});

test('attachment bytes: thrash guard — warm uploads are not re-downloaded within 1s', async () => {
  // T1093 — trimming on *insert* instead of release thrashes: re-mounting a
  // transcript larger than the 48-entry window evicts warm entries the same
  // render is about to need, re-downloading them (T1078 measured 101 images
  // → 202 object URLs). The observable shape is a warm upload fetched a second
  // time within 1s; release-only trim keeps it 0.
  clearAttachmentImageCache();
  let created = 0;
  let clock = 0;
  const fetchTimes = new Map();
  const env = {
    fetchImpl: async (url) => {
      clock += 10;
      fetchTimes.set(url, [...(fetchTimes.get(url) ?? []), clock]);
      return { ok: true, status: 200, blob: async () => new Blob(['bytes']) };
    },
    createObjectURL: () => `blob:fake/${++created}`,
    revokeObjectURL: () => {},
  };
  // 49 = one past the 48-entry window, so the remount overflows it by one.
  const ids = Array.from({ length: 49 }, (_, i) => `/api/uploads/up_thrash_${i}`);

  for (const id of ids) await retainAttachmentImage(id, 'tok', env);
  for (const id of ids) releaseAttachmentImage(id, 'tok');
  // Releasing in order evicts the oldest (id 0); the last 48 stay warm.
  const warm = new Set(ids.slice(1));

  // Remount immediately: only id 0 should be fetched again; warm ones reuse cache.
  for (const id of ids) await retainAttachmentImage(id, 'tok', env);

  const warmRefetchedWithin1s = [];
  for (const id of warm) {
    const times = fetchTimes.get(id) ?? [];
    if (times.length > 1 && times.some((t, index) => index > 0 && t - times[index - 1] < 1000)) {
      warmRefetchedWithin1s.push({ id, times });
    }
  }
  assert.deepEqual(
    warmRefetchedWithin1s,
    [],
    '同一 id 在 1 秒内被下载了第二次（把回收改回插入时会 thrash）',
  );
  assert.equal(
    (fetchTimes.get(ids[0]) ?? []).length,
    2,
    'only the entry outside the window refetches',
  );
  assert.equal(created, 50, '49 first mount + 1 refetch for the evicted entry');
  clearAttachmentImageCache();
});

test('attachment bytes: a mount before the token arrives does not poison the next one', async () => {
  clearAttachmentImageCache();
  const auths = [];
  const env = {
    fetchImpl: async (_url, init) => {
      const auth = init?.headers?.Authorization ?? '';
      auths.push(auth);
      return auth === 'Bearer tok'
        ? { ok: true, status: 200, blob: async () => new Blob(['bytes']) }
        : { ok: false, status: 401, blob: async () => new Blob([]) };
    },
    createObjectURL: () => 'blob:fake/after-reload',
    revokeObjectURL: () => {},
  };
  const url = '/api/uploads/up_reload';
  // A reload paints the transcript from local state before the connection (and
  // its token) is restored: one request with an empty bearer, and a 401.
  await assert.rejects(
    retainAttachmentImage(url, '', env),
    (error) => error.code === 'unauthorized',
  );
  // The same image mounts again with the real token and must really retry; it
  // must not join the in-flight/failed entry of the empty-token request.
  const src = await retainAttachmentImage(url, 'tok', env);
  assert.equal(src, 'blob:fake/after-reload');
  assert.deepEqual(auths, ['Bearer ', 'Bearer tok'], 'two requests, each with its own credential');
  releaseAttachmentImage(url, 'tok');
  clearAttachmentImageCache();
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
