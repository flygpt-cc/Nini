#!/usr/bin/env node
/**
 * T830 — 「清空界面缓存」 must clear *caches*, and nothing else.
 *
 *   node apps/web/scripts/web-cache.test.mjs
 *
 * T822 ② shipped the action with a prose paragraph instead of a data list. This
 * test pins the list, the classification, and the two hard promises:
 *
 *   A. the real `localStorage` / `sessionStorage` inventory is swept by class —
 *      cache keys gone, **preference keys still there**, **user data still
 *      there**; the remaining key list is printed as the before/after diff;
 *   B. a preference added to the clear list turns this file red (the explicit
 *      whitelist assertion below);
 *   C. the §38 favourites list is only a cache when the daemon owns it; on an
 *      old daemon it is the user's list and survives;
 *   D. the snapshot carries no active-session id, and after the clear the
 *      snapshot is gone from **both** tiers (storage sweep + memory map), so a
 *      cold start falls back to the list instead of pointing at a row that no
 *      longer exists.
 *
 * Runs the real modules (compiled like `settings-dialog.test.mjs`), not a copy.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');
const read = (relative) => readFileSync(path.join(src, relative), 'utf8');

/* ------------------------------------------------------------- compile */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-cache-boundary-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(src, 'lib/webCache.ts'),
    path.join(src, 'lib/sessionSnapshot.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    repoRoot,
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

const load = (relative) => import(pathToFileURL(path.join(outDir, relative)).href);
const cache = await load('apps/web/src/lib/webCache.js');
const snapshot = await load('apps/web/src/lib/sessionSnapshot.js');

/* ------------------------------------------------------------- helpers */

/** `Storage`-shaped fake: a Map, so key order and the diff are observable. */
function makeStorage(entries = {}) {
  const map = new Map(Object.entries(entries));
  return {
    get length() {
      return map.size;
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
    keys: () => [...map.keys()].sort(),
    _map: map,
  };
}

const PREF = cache.PREFERENCE_KEYS;

/**
 * One realistic browser profile: every key found by the T830 inventory, with
 * the §38 favourites capability **on** (the daemon owns the list).
 */
function realisticProfile() {
  const session = makeStorage({
    'nini.sessionSnapshot:direct:http://box\u0001p1\u0000core': '{"sessions":[{"id":"s1"}]}',
    'nini.sessionSnapshot:direct:http://box\u0001\u0000': '{"sessions":[{"id":"s2"}]}',
    // `persist:'session'` host secrets land in sessionStorage (a credential).
    'nini.web.hostSecrets': '{"h1":"secret"}',
  });
  const local = makeStorage({
    // caches
    'nini.web.favorites': '[{"id":"f1"}]',
    'nini.consolelog.box': '{"x":10,"y":10,"w":420,"h":320}',
    'nini.web.gitBox': '{"x":10,"y":10,"width":420,"height":520}',
    'nini.web.gitDiffBox': '{"width":800,"height":600}',
    // preferences (every one of them, with a value)
    ...Object.fromEntries(PREF.map((key) => [key, '"kept"'])),
    // user data
    'nini.web.entertainment.index.1': '[{"packId":"riddle"}]',
    'nini.web.entertainment.save.1.riddle': '{"packId":"riddle"}',
    // a key this app does not own (future / extension / another tool)
    'unrelated.extension': 'keep me',
  });
  return { session, local };
}

/* ------------------------------------------- A. the three-way inventory */

test('A. clear removes cache keys only: preferences and user data survive', () => {
  const { session, local } = realisticProfile();
  const localBefore = local.keys();
  const sessionBefore = session.keys();

  const result = cache.clearWebCaches({ session, local, favoritesServerOwned: true });

  assert.deepEqual(
    [...result.keys].sort(),
    [
      'nini.consolelog.box',
      'nini.sessionSnapshot:direct:http://box\u0001\u0000',
      'nini.sessionSnapshot:direct:http://box\u0001p1\u0000core',
      'nini.web.favorites',
      'nini.web.gitBox',
      'nini.web.gitDiffBox',
    ],
    'exactly the cache table from lib/webCache.ts',
  );
  assert.equal(result.cleared, 6);
  assert.deepEqual(session.keys(), ['nini.web.hostSecrets'], 'session secret table is not cache');
  assert.deepEqual(
    local.keys(),
    [
      ...PREF,
      'nini.web.entertainment.index.1',
      'nini.web.entertainment.save.1.riddle',
      'unrelated.extension',
    ].sort(),
    'preferences + user data + unknown keys must be byte-identical',
  );

  // The report's before/after diff, printed where the run log can quote it.
  console.log('[T830] localStorage before:', JSON.stringify(localBefore));
  console.log('[T830] localStorage after: ', JSON.stringify(local.keys()));
  console.log('[T830] sessionStorage before:', JSON.stringify(sessionBefore));
  console.log('[T830] sessionStorage after: ', JSON.stringify(session.keys()));
});

test('A2. nothing to clear is a 0, and a refusing store does not stop the sweep', () => {
  assert.deepEqual(cache.clearWebCaches({ session: null, local: null }), {
    cleared: 0,
    keys: [],
  });
  const local = makeStorage({ 'nini.web.gitBox': '{}', 'nini.web.lang': '"zh"' });
  const hostile = {
    get length() {
      return local.length;
    },
    key: (index) => local.key(index),
    getItem: (key) => local.getItem(key),
    removeItem: (key) => {
      if (key === 'nini.web.gitBox') throw new Error('nope');
      local.removeItem(key);
    },
  };
  assert.deepEqual(cache.clearWebCaches({ local: hostile }), { cleared: 0, keys: [] });
  assert.deepEqual(local.keys(), ['nini.web.gitBox', 'nini.web.lang'], 'a refusal changes nothing');
});

/* ------------------------------------ B. the preference whitelist lock */

test('B. a preference key can never be in the clear list (this assertion is the lock)', () => {
  for (const key of PREF) {
    assert.equal(cache.classifyCacheKey(key, { favoritesServerOwned: true }), 'preference', key);
    assert.ok(
      !cache.CACHE_LOCAL_KEYS.includes(key),
      `${key} is a preference; putting it in CACHE_LOCAL_KEYS must turn this test red`,
    );
    assert.ok(!key.startsWith(cache.SNAPSHOT_KEY_PREFIX), `${key} cannot be a snapshot`);
  }
  // Every key the clear list *does* claim must classify as cache, i.e. adding a
  // preference (or a user-data key) to the list fails here too.
  assert.deepEqual(
    [...cache.CACHE_LOCAL_KEYS].filter(
      (key) => cache.classifyCacheKey(key, { favoritesServerOwned: true }) !== 'cache',
    ),
    [],
    'CACHE_LOCAL_KEYS may only contain cache keys',
  );
  // "缓存容量" is the classic name/meaning trap: the name says cache, it is a setting.
  assert.equal(cache.classifyCacheKey('nini.localCacheMb'), 'preference');
  // Game archives are user data even though their prefix looks like a namespace.
  assert.equal(cache.classifyCacheKey('nini.web.entertainment.save.1.riddle'), 'user-data');
  // Unknown keys default to "do not delete".
  assert.equal(cache.classifyCacheKey('unrelated.extension'), 'unknown');
});

/* ---------------------------------- C. favourites: cache only server-side */

test('C. a local favourites list is the user’s list, not a cache', () => {
  const local = makeStorage({
    'nini.web.favorites': '[{"id":"f1"}]',
    'nini.web.gitBox': '{}',
  });
  const result = cache.clearWebCaches({ local, favoritesServerOwned: false });
  assert.deepEqual(result.keys, ['nini.web.gitBox'], 'the old daemon keeps its list');
  assert.deepEqual(local.keys(), ['nini.web.favorites']);

  // Same store, daemon owns the list ⇒ the local copy is a cache.
  const owned = makeStorage({
    'nini.web.favorites': '[{"id":"f1"}]',
    'nini.web.gitBox': '{}',
  });
  assert.equal(cache.clearWebCaches({ local: owned, favoritesServerOwned: true }).cleared, 2);
  assert.deepEqual(owned.keys(), []);
});

test('C2. T841 probe decides the clear (stale marker true + downgrade ⇒ favourites survive)', async () => {
  // The narrow window from T830: the cached `favoritesRemote` marker is still
  // true (a storage flag) while the daemon just downgraded (its `/api/info`
  // no longer advertises `favorites`). The old wiring passed the stale marker
  // straight to clearWebCaches → deleted the local list. T841 re-probes first.
  const local = makeStorage({
    'nini.web.favorites': '[{"id":"f1"}]',
    'nini.web.gitBox': '{}',
    // the remembered marker says server-owned (true)
    'nini.web.favorites.remote': '1',
  });
  const owned = await cache.probeFavoritesServerOwned(async () => ({ capabilities: ['sessions'] }));
  assert.equal(owned, false, 'the fresh /api/info answer wins over the stale marker');
  const result = cache.clearWebCaches({ local, favoritesServerOwned: owned });
  assert.deepEqual(result.keys, ['nini.web.gitBox'], 'only caches are cleared');
  assert.deepEqual(local.keys(), ['nini.web.favorites', 'nini.web.favorites.remote']);
});

test('C3. T841 marker false + probe still advertises favourites ⇒ the copy is cleared', async () => {
  const local = makeStorage({
    'nini.web.favorites': '[{"id":"f1"}]',
    'nini.web.gitBox': '{}',
  });
  const owned = await cache.probeFavoritesServerOwned(async () => ({
    capabilities: ['sessions', 'favorites'],
  }));
  assert.equal(owned, true, 'the daemon owns the list now');
  const result = cache.clearWebCaches({ local, favoritesServerOwned: owned });
  assert.deepEqual(result.keys.sort(), ['nini.web.favorites', 'nini.web.gitBox']);
});

test('C4. T841 probe failure (offline / timeout) is fail-closed: favourites stay', async () => {
  const local = makeStorage({ 'nini.web.favorites': '[{"id":"f1"}]' });
  for (const failure of [
    async () => {
      throw new Error('offline');
    },
    async () => {
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    },
  ]) {
    const owned = await cache.probeFavoritesServerOwned(failure);
    assert.equal(owned, false, 'a failed probe never authorises deleting favourites');
    const result = cache.clearWebCaches({ local, favoritesServerOwned: owned });
    assert.deepEqual(result.keys, []);
    assert.deepEqual(local.keys(), ['nini.web.favorites']);
  }
  // A malformed / non-object answer is not an authorisation either.
  assert.equal(await cache.probeFavoritesServerOwned(async () => null), false);
  assert.equal(
    await cache.probeFavoritesServerOwned(async () => ({ capabilities: 'favorites' })),
    false,
  );
});

test('C5. T841 SettingsPage probes /api/info fresh (cache:false) and no longer trusts favoritesRemote', () => {
  const src = read('components/SettingsPage.tsx');
  assert.match(src, /probeFavoritesServerOwned/);
  assert.match(
    src,
    /request[^(]*\([^)]*'\/api\/info'|'GET',\s*'\/api\/info'|transport[^;]*\/api\/info/s,
  );
  assert.match(src, /cache:\s*false/, 'the probe must bypass the 5s /api/info GET cache');
  assert.doesNotMatch(
    src.replace(/\/\*[\s\S]*?\*\//g, ''),
    /favoritesServerOwned:\s*favoritesRemote/,
    'the stale marker must not decide the clear any more',
  );
});

/* ------------------------ D. no residual snapshot; active falls back */

test('D. snapshot carries no active id, and the clear drops both tiers', () => {
  const store = makeStorage();
  snapshot.setSessionSnapshotStoreForTest(store);
  try {
    const scope = 'direct:http://box\u0001p1\u0000core';
    snapshot.saveSessionSnapshot(scope, {
      sessions: [
        { id: 's1', title: 'one' },
        { id: 's2', title: 'two' },
      ],
      pinnedIds: ['s2'],
      order: ['s2', 's1'],
    });
    const before = snapshot.loadSessionSnapshot(scope);
    assert.ok(before, 'the snapshot was written');
    assert.deepEqual(
      Object.keys(before).sort(),
      ['at', 'order', 'pinnedIds', 'sessions'],
      'no active-session id is persisted anywhere in the snapshot',
    );

    let forgot = 0;
    const result = cache.clearWebCaches({
      session: store,
      favoritesServerOwned: true,
      forgetSnapshot: () => {
        forgot += 1;
        snapshot.clearSessionSnapshot();
      },
    });
    assert.equal(forgot, 1, 'the memory tier is dropped in the same click');
    assert.equal(result.cleared, 1);
    assert.equal(store.length, 0, 'the storage tier is gone');
    assert.equal(snapshot.loadSessionSnapshot(scope), null, 'no residual snapshot in either tier');
  } finally {
    snapshot.setSessionSnapshotStoreForTest(null);
  }
});

test('D2. cold start falls back to the list when the remembered active row is gone', () => {
  // `activeSessionId` is memory-only; the cold start picks `sessionOrder[0]`
  // and keeps the remembered id only when that row survived the scope prune.
  const store = read('store/useStore.ts');
  assert.match(store, /const activeSessionId = sessionOrder\[0\];/);
  assert.match(
    store,
    /activeSessionId: active && kept\.sessions\[active\] \? active : activeSessionId,/,
    'a remembered id that is not in the list falls back to the first row',
  );
  // The snapshot itself has no id field (asserted at runtime in D above).
  assert.ok(!/activeSessionId/.test(read('lib/sessionSnapshot.ts')));
});

/* -------------------------------------------------- E. the copy is true */

test('E. the button names what it does and the hint names what stays', () => {
  const i18n = read('lib/i18n.ts');
  const page = read('components/SettingsPage.tsx');
  assert.match(i18n, /'settings\.danger\.cache': \{\s*zh: '清空界面缓存',\s*en: 'Clear UI cache',/);
  assert.match(i18n, /zh: '确认清空界面缓存？'/);
  assert.match(i18n, /zh: '已清空界面缓存（\{count\} 项）'/);
  assert.ok(!i18n.includes('清空网页缓存'), 'the old over-broad name is gone');
  const hint = i18n.match(/'settings\.danger\.cacheHint': \{\s*zh: '([^']+)',\s*en: '([^']+)',/);
  assert.ok(hint, 'cacheHint exists in both languages');
  assert.match(hint[1], /本地会话库与偏好/, 'Chinese hint promises transcripts + preferences stay');
  assert.match(hint[2], /transcripts and preferences stay/, 'English hint says the same');
  assert.ok(!page.includes('清空网页缓存'));
  // T841: the two-step confirm spells out that server-owned favourites are safe.
  assert.match(
    page,
    /confirmQuestion=\{`\$\{t\('settings\.danger\.cacheConfirm'\)\} \$\{t\('settings\.danger\.cacheConfirmKeepFavorites'\)\}`\}/,
  );
  const keep = i18n.match(
    /'settings\.danger\.cacheConfirmKeepFavorites': \{\s*zh: '([^']+)',\s*en: '([^']+)',/,
  );
  assert.ok(keep, 'the keep-favourites line exists in both languages');
  assert.match(keep[1], /收藏不会被删除/);
  assert.match(keep[2], /Favourites? stored on the server/i);
});
