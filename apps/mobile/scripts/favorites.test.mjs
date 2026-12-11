#!/usr/bin/env node
/**
 * Favorites on the phone (contract §38) — the pure data layer.
 *
 *   node apps/mobile/scripts/favorites.test.mjs
 *
 * The native sheet and the store need a device; the rules that regress
 * silently are all in `src/favorites/api.ts`, which has **no imports**, so
 * node's type stripping runs the shipped file directly:
 *
 *   1. `GET /api/favorites` shapes (documented envelope, bare array, junk) →
 *      rows, ordered `savedAt` DESC / `id` DESC, duplicates collapsed;
 *   2. the `POST` body: camelCase wire names, `savedAt` never sent, `role`
 *      defaults to `assistant`, blank optionals become `null`, and the §38.4
 *      refusals (blank id/text, 64 KiB, 256-char id) happen locally;
 *   3. `favorites.changed` applied incrementally: `added` dedupes a known id
 *      and asks for **one** reload only when the content is unknown, `removed`
 *      drops, `cleared` empties, an unknown action changes nothing;
 *   4. idempotency: the same id added twice is one row (the replay case);
 *   5. the capability gate and the 404 degradation of an older daemon;
 *   6. the offline cache: a snapshot reads back, garbage reads as `[]`, and a
 *      failed write is reported (`false`) instead of thrown;
 *   7. the error → wording mapping (offline / too large / unsupported).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const api = await import(pathToFileURL(path.join(srcDir, 'favorites', 'api.ts')).href);

/* --------------------------------------------------------------- fixtures */

const ISO = (n) => new Date(Date.UTC(2026, 11, 12, 9, 0, 0, n)).toISOString();

function row(id, overrides = {}) {
  return {
    id,
    sessionId: 'ses_1',
    sessionTitle: '周报整理',
    role: 'assistant',
    text: `body-${id}`,
    model: 'gpt-5',
    at: ISO(0),
    savedAt: ISO(1),
    ...overrides,
  };
}

/* ------------------------------------------------------------------ parsing */

test('GET envelope parses into rows ordered savedAt DESC, ties by id DESC', () => {
  const items = api.parseFavorites({
    items: [
      row('msg_a', { savedAt: ISO(1) }),
      row('msg_b', { savedAt: ISO(3) }),
      row('msg_c', { savedAt: ISO(1) }),
    ],
    total: 3,
  });
  assert.deepEqual(
    items.map((item) => item.id),
    ['msg_b', 'msg_c', 'msg_a'],
  );
  assert.equal(items[0].sessionTitle, '周报整理');
});

test('a bare array parses too, and malformed rows are dropped (total parser)', () => {
  assert.deepEqual(api.parseFavorites([row('msg_a')]).map((item) => item.id), ['msg_a']);
  const items = api.parseFavorites({
    items: [
      row('ok'),
      { id: '', text: 'x' }, // no id
      { id: 'no_text', text: '   ' }, // blank text
      { id: 'no_text_field' }, // missing text
      null,
      42,
      'nope',
      row('ok'), // duplicate id → collapsed
    ],
  });
  assert.deepEqual(
    items.map((item) => item.id),
    ['ok'],
  );
});

test('empty / unexpected shapes mean "no favorites", never a throw', () => {
  for (const raw of [undefined, null, {}, { items: null }, { items: 'x' }, '', 7, [], { total: 9 }]) {
    assert.deepEqual(api.parseFavorites(raw), [], `raw=${JSON.stringify(raw)}`);
  }
});

test('wire nulls and a missing savedAt are tolerated', () => {
  const [item] = api.parseFavorites({
    items: [{ id: 'm', text: 'hi', sessionId: null, sessionTitle: '', model: null }],
  });
  assert.equal(item.sessionId, null);
  assert.equal(item.sessionTitle, null);
  assert.equal(item.role, 'assistant');
  assert.equal(item.savedAt, '');
});

test('POST response reads {favorite} or a bare row; otherwise null', () => {
  assert.equal(api.favoriteFromPostResponse({ ok: true, favorite: row('m') }).id, 'm');
  assert.equal(api.favoriteFromPostResponse(row('m')).id, 'm');
  assert.equal(api.favoriteFromPostResponse({ ok: true, created: false }), null);
  assert.equal(api.favoriteFromPostResponse(null), null);
  assert.equal(api.favoriteFromPostResponse('nope'), null);
});

/* ------------------------------------------------------------ request body */

test('POST body uses the contract camelCase names and never sends savedAt', () => {
  const result = api.favoriteBody({
    id: '  msg_1  ',
    text: '原文 **markdown**',
    sessionId: 'ses_1',
    sessionTitle: '周报整理',
    model: 'gpt-5',
    at: ISO(0),
    // A caller that hands the whole row in must not leak the server field.
    savedAt: ISO(9),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.body, {
    id: 'msg_1',
    sessionId: 'ses_1',
    sessionTitle: '周报整理',
    role: 'assistant',
    text: '原文 **markdown**',
    model: 'gpt-5',
    at: ISO(0),
  });
  assert.equal('savedAt' in result.body, false);
  // Snake_case is not the wire shape; it must not appear either.
  assert.equal('session_id' in result.body, false);
});

test('role is kept when given and blank optionals become null', () => {
  const user = api.favoriteBody({ id: 'm', text: 'hi', role: 'user' });
  assert.equal(user.body.role, 'user');
  const sparse = api.favoriteBody({
    id: 'm',
    text: 'hi',
    sessionId: '   ',
    sessionTitle: '',
    model: null,
    at: null,
  });
  assert.equal(sparse.body.sessionId, null);
  assert.equal(sparse.body.sessionTitle, null);
  assert.equal(sparse.body.model, null);
  assert.equal(sparse.body.at, null);
});

test('§38.4 refusals happen locally instead of costing a 422', () => {
  assert.deepEqual(api.favoriteBody({ id: '  ', text: 'x' }), {
    ok: false,
    problem: 'missing_id',
  });
  assert.deepEqual(api.favoriteBody({ id: 'm', text: '  ' }), {
    ok: false,
    problem: 'missing_text',
  });
  assert.deepEqual(api.favoriteBody({ id: 'm'.repeat(257), text: 'x' }), {
    ok: false,
    problem: 'id_too_long',
  });
  // Exactly 64 KiB passes; one byte over is refused, not truncated.
  const exact = 'a'.repeat(65536);
  assert.equal(api.favoriteBody({ id: 'm', text: exact }).ok, true);
  assert.deepEqual(api.favoriteBody({ id: 'm', text: `${exact}a` }), {
    ok: false,
    problem: 'too_large',
  });
  // 中文 is 3 bytes per character — the cap counts bytes, not code points.
  assert.equal(api.utf8Length('中'.repeat(3)), 9);
  // 21845 × 3 = 65535 bytes (fits); one more character is 65538 (refused).
  assert.equal(api.favoriteBody({ id: 'm', text: '中'.repeat(21845) }).ok, true);
  assert.equal(api.favoriteBody({ id: 'm', text: '中'.repeat(21846) }).ok, false);
});

test('the delete path encodes the id exactly once', () => {
  assert.equal(api.favoriteDeletePath('msg_1'), '/api/favorites/msg_1');
  assert.equal(api.favoriteDeletePath('a/b c'), '/api/favorites/a%2Fb%20c');
});

/* --------------------------------------------------------- list maintenance */

test('withFavorite dedupes by id and keeps the list newest-first', () => {
  const first = api.withFavorite([], {
    ...api.parseFavoriteTurn(row('m1', { savedAt: ISO(1) })),
  });
  const second = api.withFavorite(first, api.parseFavoriteTurn(row('m2', { savedAt: ISO(2) })));
  assert.deepEqual(
    second.map((item) => item.id),
    ['m2', 'm1'],
  );
  // The authoritative row replaces the optimistic one — one row, new text.
  const replaced = api.withFavorite(second, api.parseFavoriteTurn(row('m1', { text: 'server' })));
  assert.equal(replaced.length, 2);
  assert.equal(replaced.find((item) => item.id === 'm1').text, 'server');
  assert.equal(api.isFavorited(replaced, 'm1'), true);
  assert.equal(api.isFavorited(replaced, 'm9'), false);
});

test('withoutFavorite is idempotent for an unknown id', () => {
  const items = [api.parseFavoriteTurn(row('a')), api.parseFavoriteTurn(row('b'))];
  assert.deepEqual(
    api.withoutFavorite(items, 'a').map((item) => item.id),
    ['b'],
  );
  assert.equal(api.withoutFavorite(items, 'zzz').length, 2);
});

/* ------------------------------------------------------- favorites.changed */

test('added for a known id is a no-op (our own echo / a replay)', () => {
  const items = [api.parseFavoriteTurn(row('m1'))];
  const plan = api.applyFavoritesEvent(items, { action: 'added', id: 'm1', count: 1 });
  assert.equal(plan.reload, false);
  assert.equal(plan.ignored, false);
  assert.equal(plan.items, items, 'same instance: nothing to re-render');
  assert.equal(plan.count, 1);
});

test('added for an unknown id asks for exactly one reload', () => {
  const items = [];
  const plan = api.applyFavoritesEvent(items, { action: 'added', id: 'm2', count: 4 });
  assert.equal(plan.reload, true);
  assert.equal(plan.count, 4);
  assert.deepEqual(plan.items, []);
});

test('the same id added twice never duplicates (idempotent replay)', () => {
  const items = [api.parseFavoriteTurn(row('m1'))];
  for (const seq of [1, 2, 3]) {
    const plan = api.applyFavoritesEvent(items, { action: 'added', id: 'm1', count: seq });
    assert.equal(plan.reload, false);
    assert.equal(plan.items.length, 1);
  }
});

test('removed drops the row and calibrates the count', () => {
  const items = ['m1', 'm2', 'm3'].map((id) => api.parseFavoriteTurn(row(id)));
  const plan = api.applyFavoritesEvent(items, { action: 'removed', id: 'm2', count: 2 });
  assert.deepEqual(
    plan.items.map((item) => item.id),
    ['m1', 'm3'],
  );
  assert.equal(plan.count, 2);
  assert.equal(plan.reload, false);
  // A removal for an id we do not hold is a no-op (the other device was first).
  const again = api.applyFavoritesEvent(plan.items, { action: 'removed', id: 'm2', count: 2 });
  assert.equal(again.items, plan.items);
});

test('cleared empties the list without a fetch', () => {
  const items = [api.parseFavoriteTurn(row('m1'))];
  const plan = api.applyFavoritesEvent(items, { action: 'cleared', id: null, count: 0 });
  assert.deepEqual(plan.items, []);
  assert.equal(plan.count, 0);
  assert.equal(plan.reload, false);
});

test('an unknown action or malformed data is ignored', () => {
  const items = [api.parseFavoriteTurn(row('m1'))];
  for (const data of [
    { action: 'renamed', id: 'm1', count: 1 },
    { action: 'added' }, // no id
    { action: 'added', id: '' },
    null,
    'nope',
    {},
  ]) {
    const plan = api.applyFavoritesEvent(items, data);
    assert.equal(plan.reload, false, `reload for ${JSON.stringify(data)}`);
    assert.equal(plan.items.length, 1);
    assert.equal(plan.ignored, true);
  }
});

test('a NaN / string count is not trusted for the badge', () => {
  const data = api.favoritesChangedData({ action: 'added', id: 'x', count: '5' });
  assert.equal(data.count, null);
  assert.equal(api.favoritesChangedData({ action: 'cleared' }).count, null);
  assert.equal(api.favoritesChangedData({ action: 'nope' }), null);
});

/* ------------------------------------------------------ capability / 404 */

test('the favorites capability is the only gate, and a 404 means "old daemon"', () => {
  assert.equal(api.FAVORITES_CAPABILITY, 'favorites');
  assert.equal(api.hasFavoritesCapability(['files', 'favorites', 'workspaces']), true);
  assert.equal(api.hasFavoritesCapability(['files', 'workspaces']), false);
  assert.equal(api.hasFavoritesCapability([]), false);
  assert.equal(api.hasFavoritesCapability(null), false);
  assert.equal(api.hasFavoritesCapability(undefined), false);
  assert.equal(api.hasFavoritesCapability('favorites'), false);

  assert.equal(api.isUnsupportedFavoritesError({ status: 404 }), true);
  assert.equal(api.isUnsupportedFavoritesError({ status: 422 }), false);
  assert.equal(api.isUnsupportedFavoritesError(new Error('offline')), false);
  assert.equal(api.isUnsupportedFavoritesError(null), false);
});

/* ------------------------------------------------------------- offline cache */

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    async getItem(key) {
      calls.push(['get', key]);
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      calls.push(['set', key]);
      map.set(key, value);
    },
    read(key) {
      return map.get(key);
    },
  };
}

test('the cache key is per daemon address, with a sane fallback', () => {
  assert.equal(api.favoritesCacheKey('http://127.0.0.1:4096'), 'nini.favorites.mobile.v1:http://127.0.0.1:4096');
  assert.equal(api.favoritesCacheKey(''), 'nini.favorites.mobile.v1');
  assert.equal(api.favoritesCacheKey(null), 'nini.favorites.mobile.v1');
  assert.equal(api.favoritesCacheKey('  '), 'nini.favorites.mobile.v1');
});

test('a written snapshot reads back on a dead network', async () => {
  const storage = memoryStorage();
  const items = [api.parseFavoriteTurn(row('m1')), api.parseFavoriteTurn(row('m2', { savedAt: ISO(5) }))];
  assert.equal(await api.writeFavoritesCache(storage, 'http://host:1', items), true);
  const back = await api.readFavoritesCache(storage, 'http://host:1');
  assert.deepEqual(
    back.map((item) => item.id),
    ['m2', 'm1'],
  );
});

test('a corrupt / missing / foreign-scope snapshot reads as []', async () => {
  const corrupt = memoryStorage({ [api.favoritesCacheKey('s')]: 'not json{' });
  assert.deepEqual(await api.readFavoritesCache(corrupt, 's'), []);
  assert.deepEqual(await api.readFavoritesCache(memoryStorage(), 's'), []);
  // Another daemon's key never leaks into this scope.
  const scoped = memoryStorage();
  await api.writeFavoritesCache(scoped, 'a', [api.parseFavoriteTurn(row('m1'))]);
  assert.deepEqual(await api.readFavoritesCache(scoped, 'b'), []);
});

test('a failed cache write is reported, never thrown; no storage is "not cached"', async () => {
  const broken = {
    async getItem() {
      return null;
    },
    async setItem() {
      throw new Error('quota');
    },
  };
  assert.equal(await api.writeFavoritesCache(broken, 's', [api.parseFavoriteTurn(row('m1'))]), false);
  assert.equal(await api.writeFavoritesCache(null, 's', []), false);
  assert.deepEqual(await api.readFavoritesCache(null, 's'), []);
  // A read that throws is an empty cache, not a crash on boot.
  const throwing = {
    async getItem() {
      throw new Error('disk');
    },
    async setItem() {},
  };
  assert.deepEqual(await api.readFavoritesCache(throwing, 's'), []);
});

/* ------------------------------------------------------------------ errors */

test('each failure earns one readable key', () => {
  assert.equal(api.favoriteErrorKey({ status: 404 }), 'mobile.favorites.error.unsupported');
  assert.equal(api.favoriteErrorKey({ status: 422, code: 'favorite_too_large' }), 'mobile.favorites.error.tooLarge');
  assert.equal(api.favoriteErrorKey({ status: 422, code: 'unprocessable' }), 'mobile.favorites.error.invalid');
  assert.equal(api.favoriteErrorKey({ status: 401 }), 'mobile.favorites.error.unauthorized');
  assert.equal(api.favoriteErrorKey({ status: 500 }), 'mobile.favorites.error.failed');
  assert.equal(api.favoriteErrorKey(new Error('Unable to resolve host')), 'mobile.favorites.error.offline');
  assert.equal(api.favoriteErrorKey(undefined), 'mobile.favorites.error.offline');
  assert.equal(api.favoriteProblemKey('too_large'), 'mobile.favorites.error.tooLarge');
  assert.equal(api.favoriteProblemKey('missing_text'), 'mobile.favorites.error.invalid');
  assert.equal(api.favoriteProblemKey('missing_id'), 'mobile.favorites.error.invalid');
});

/* ------------------------------------------------------------------ export */

test('markdown export carries the turn body and metadata, not the raw savedAt field', () => {
  const turn = api.parseFavoriteTurn(row('m1', { at: null, savedAt: ISO(7), text: '# 标题\n正文' }));
  const md = api.favoriteMarkdown(turn, '未命名会话');
  assert.match(md, /^## 周报整理/);
  assert.match(md, /gpt-5/);
  assert.match(md, /# 标题\n正文/);
  // No serialized object leaks into the clipboard text.
  assert.doesNotMatch(md, /savedAt|sessionId/);
  // A deleted session falls back to the caller's label.
  const orphan = api.parseFavoriteTurn(row('m2', { sessionTitle: null }));
  assert.match(api.favoriteMarkdown(orphan, '未命名会话'), /^## 未命名会话/);
  const many = api.favoritesMarkdown([turn, orphan], '未命名会话');
  assert.equal(many.split('\n---\n').length, 2);
});
