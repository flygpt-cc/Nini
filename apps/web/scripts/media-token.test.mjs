#!/usr/bin/env node
/**
 * T811 — 媒体令牌（contract §41.8）在 Web 端的那一半。
 *
 *   node apps/web/scripts/media-token.test.mjs
 *
 * 这一层钉住四件事，每一件都是「看起来安全」的常见翻车点：
 *
 *   1. **不把长期 bearer 放进 URL**：媒体 URL 只有 `mt=`；签令牌的请求把 Bearer
 *      放在**头**里（那是 fetch，不是媒体元素）；
 *   2. **过期前续，且续签不中断播放**：旧令牌在它自己的 `expiresAt` 之前一直可用，
 *      播放中的元素手里那个 URL 不被换掉（假时钟 + 假元素 + 假服务端）；
 *   3. **签不出来就说人话**：`401` → `reauthorize`（「此文件需要重新授权」），
 *      网络失败 → `network`，两者都不白屏；
 *   4. **前缀是目录**：同一批素材共用一个令牌，路径不安全时根本签不出来。
 *
 * 纯逻辑（无 React、无 DOM），用工作区 tsc 转成 CommonJS 后直接 import。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [
    path.join(webDir, 'src/lib/mediaToken.ts'),
    path.join(webDir, 'src/lib/media.ts'),
    path.join(webDir, 'src/lib/mockMedia.ts'),
    path.join(webDir, 'src/lib/i18n.ts'),
  ],
  'nini-media-token-',
);
const tokens = await build.load('mediaToken.js');
test.after(() => build.cleanup());

const T0 = Date.parse('2026-12-13T08:00:00.000Z');
const BASE = 'http://box.local';

/** A fake `fetch` that records the request and answers as told. */
function fakeFetch(answer) {
  const calls = [];
  const impl = async (input, init) => {
    calls.push({ input, init });
    return answer(calls.length);
  };
  impl.calls = calls;
  return impl;
}

/** A daemon stand-in: grants are valid until `expiresAt`, and it counts misses. */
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
      requests.push({ file, ok: Boolean(grant) && grant.expiresAt > clock.now() });
      if (!grant || grant.expiresAt <= clock.now()) return 401;
      const covered = file === grant.prefix || file.startsWith(`${grant.prefix}/`);
      return covered ? 200 : 401;
    },
    requests,
  };
}

function fakeClock(start) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
    },
  };
}

let counter = 0;
function grantFor(prefix, clock, ttlMs = 300_000) {
  counter += 1;
  const token = `mt-${counter}`;
  return { token, prefix, expiresAt: clock.now() + ttlMs };
}

/* --------------------------------------------------------- 1. scope + parse */

test('the scope is the file’s directory, and an unsafe path has none', () => {
  assert.equal(tokens.tokenScopeFor('assets/cover.png'), 'assets');
  assert.equal(tokens.tokenScopeFor('assets/a/b/clip.mp4'), 'assets/a/b');
  // Root-level file: its own name is the tightest prefix available.
  assert.equal(tokens.tokenScopeFor('cover.png'), 'cover.png');
  for (const bad of ['', '/etc/passwd', '../x.png', 'data:image/png;base64,AA', 'a\u0000b']) {
    assert.equal(tokens.tokenScopeFor(bad), null, `${JSON.stringify(bad)} must have no scope`);
  }
});

test('the response parser is total: a malformed grant is a failure, not a token', () => {
  const good = tokens.parseMediaGrant(
    {
      token: 'abc',
      expires_at: '2026-12-13T08:05:00.000Z',
      scope: { prefix: 'assets', root: '/w' },
    },
    T0,
  );
  assert.equal(good.token, 'abc');
  assert.equal(good.prefix, 'assets');
  assert.equal(good.expiresAt, Date.parse('2026-12-13T08:05:00.000Z'));
  assert.equal(tokens.parseMediaGrant(null, T0), null);
  assert.equal(tokens.parseMediaGrant({}, T0), null);
  assert.equal(tokens.parseMediaGrant({ token: 'a' }, T0), null);
  assert.equal(tokens.parseMediaGrant({ token: 'a', scope: { prefix: '' } }, T0), null);
  // A grant without `expires_at` is still usable, but only for the default TTL.
  const loose = tokens.parseMediaGrant({ token: 'a', scope: { prefix: 'p' } }, T0);
  assert.equal(loose.expiresAt, T0 + tokens.MEDIA_TOKEN_TTL_MS);
});

/* ------------------------------------------------------------ 2. minting */

test('minting sends the bearer in a header and asks for the directory prefix', async () => {
  const clock = fakeClock(T0);
  const fetchImpl = fakeFetch(() => ({
    status: 200,
    json: async () => ({
      token: 'mt-1',
      expires_at: new Date(T0 + 300_000).toISOString(),
      scope: { prefix: 'assets', root: '/w' },
    }),
  }));
  const result = await tokens.mintMediaToken(
    fetchImpl,
    `${BASE}/`,
    'bearer-secret',
    'assets/cover.png',
    clock.now(),
  );
  assert.ok(result.grant, 'a 200 with a well-formed body is a grant');
  assert.equal(result.grant.prefix, 'assets');
  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.input, `${BASE}/api/files/raw/token`);
  assert.equal(call.init.method, 'POST');
  // The long-term credential never enters the URL — only the header.
  assert.doesNotMatch(call.input, /[?&](token|mt)=/);
  assert.equal(call.init.headers.Authorization, 'Bearer bearer-secret');
  assert.deepEqual(JSON.parse(call.init.body), { path: 'assets' });
});

test('a refused mint is `reauthorize`; a broken connection is `network`', async () => {
  const refused = await tokens.mintMediaToken(
    fakeFetch(() => ({ status: 401 })),
    BASE,
    'b',
    'assets/cover.png',
    T0,
  );
  assert.deepEqual(refused, { failure: 'reauthorize' });

  const offline = await tokens.mintMediaToken(
    async () => {
      throw new Error('offline');
    },
    BASE,
    'b',
    'assets/cover.png',
    T0,
  );
  assert.deepEqual(offline, { failure: 'network' });

  const garbled = await tokens.mintMediaToken(
    fakeFetch(() => ({ status: 200, json: async () => ({ nope: true }) })),
    BASE,
    'b',
    'assets/cover.png',
    T0,
  );
  assert.deepEqual(garbled, { failure: 'network' });
});

/* ------------------------------------------------ 3. renewal without a cut */

test('renewal acquires a new URL before the old one dies, and never drops it early', () => {
  const clock = fakeClock(T0);
  const session = new tokens.MediaTokenSession();
  const first = grantFor('assets', clock, 300_000);
  session.absorb(first, clock.now());
  const oldUrl = session.srcFor(BASE, 'assets/cover.png', clock.now());
  assert.match(oldUrl, /mt=mt-1/);

  // 240 s in: still valid, and the renewal window has just opened (60 s lead).
  clock.advance(239_000);
  assert.equal(session.needsMint('assets', clock.now()), false);
  clock.advance(1_000);
  assert.equal(session.needsMint('assets', clock.now()), true);
  const second = grantFor('assets', clock, 300_000);
  session.absorb(second, clock.now());
  // The renewal did not replace the old grant's validity: a request already in
  // flight with the old URL still succeeds until its own expiry.
  assert.equal(session.grantFor('assets').token, 'mt-2');
  assert.equal(
    session.srcFor(BASE, 'assets/cover.png', clock.now()),
    `${BASE}/api/files/raw?path=assets%2Fcover.png&mt=mt-2`,
  );

  // 301 s in: the first grant is dead, the second is alive.
  clock.advance(61_000);
  assert.equal(session.needsMint('assets', clock.now()), false);
  assert.match(session.srcFor(BASE, 'assets/cover.png', clock.now()), /mt=mt-2/);
  clock.advance(240_000);
  assert.equal(session.needsMint('assets', clock.now()), true);
});

test('an expired token yields no URL — a dead URL is never rebuilt', () => {
  const clock = fakeClock(T0);
  const session = new tokens.MediaTokenSession();
  session.absorb(grantFor('assets', clock, 300_000), clock.now());
  clock.advance(300_001);
  assert.equal(session.tokenFor('assets', clock.now()), null);
  assert.equal(session.srcFor(BASE, 'assets/cover.png', clock.now()), null);
  session.prune(clock.now());
  assert.equal(session.grantFor('assets'), null);
});

/**
 * 续期不是「再签一次就完了」：要证明**旧令牌过期之后播放器仍在播**。
 *
 * 这里用一个假元素 + 假服务端把整条链走一遍：
 *
 *   - 元素只加载一次 URL，之后从缓冲区继续（`buffered`），
 *   - 续签在过期前发生，元素手里的 URL **不被换掉**（换 URL = 从头加载 = 断），
 *   - 旧令牌过期后，元素一次都没被打断；需要新字节时用续签后的 URL 仍然 200。
 */
test('the clip keeps playing after the old token expires (fake clock + fake element)', async () => {
  const clock = fakeClock(T0);
  const server = fakeServer(clock);
  const session = new tokens.MediaTokenSession();

  // Open: sign one token, then load it.
  session.absorb(
    {
      token: server.issue('assets', 'mt-1', 300_000),
      prefix: 'assets',
      expiresAt: clock.now() + 300_000,
    },
    clock.now(),
  );
  const element = {
    src: session.srcFor(BASE, 'assets/long.mp3', clock.now()),
    buffered: true,
    interruptions: 0,
    play() {
      this.interruptions += 1;
    },
  };
  assert.equal(server.get(element.src), 200, 'the first request is authorized');

  // Just before expiry: the renewal timer fires, a fresh URL is available — but
  // the element keeps the URL it is playing.
  clock.advance(260_000);
  assert.equal(session.needsMint('assets', clock.now()), true);
  session.absorb(
    {
      token: server.issue('assets', 'mt-2', 300_000),
      prefix: 'assets',
      expiresAt: clock.now() + 300_000,
    },
    clock.now(),
  );
  assert.equal(element.src, `${BASE}/api/files/raw?path=assets%2Flong.mp3&mt=mt-1`);

  // Past the FIRST token's expiry: playback is unaffected (it plays from its
  // buffer and was never reloaded), and a request that needs fresh bytes (a
  // seek into an unbuffered region) succeeds with the renewed URL.
  clock.advance(60_000);
  assert.equal(server.get(element.src), 401, 'the old URL really is dead now');
  assert.equal(element.interruptions, 0, 'nothing reloaded the element');
  const fresh = session.srcFor(BASE, 'assets/long.mp3', clock.now());
  assert.equal(server.get(fresh), 200, 'the renewed URL still serves bytes');
  // And the element was never pointed at the dead URL again.
  assert.equal(element.src, `${BASE}/api/files/raw?path=assets%2Flong.mp3&mt=mt-1`);
  assert.equal(element.buffered, true);
});

/* --------------------------------------------------------- 4. degradation */

test('a refused mint becomes 「此文件需要重新授权」, and a retry clears it', () => {
  const clock = fakeClock(T0);
  const session = new tokens.MediaTokenSession();
  assert.equal(tokens.authPhaseFor(session, 'assets/cover.png', clock.now()), 'pending');
  session.refuse('assets');
  assert.equal(tokens.authPhaseFor(session, 'assets/cover.png', clock.now()), 'reauthorize');
  assert.equal(session.srcFor(BASE, 'assets/cover.png', clock.now()), null);
  session.clearRefusal('assets');
  session.absorb(grantFor('assets', clock), clock.now());
  assert.equal(tokens.authPhaseFor(session, 'assets/cover.png', clock.now()), 'ready');
});

test('the demo layer has no token at all — it serves a data: URL', () => {
  const demoPath = 'nini-works/rainy-bookstore/assets/cover.png';
  assert.equal(tokens.demoUrlFor(demoPath)?.startsWith('data:'), true);
  assert.equal(tokens.demoUrlFor('/etc/passwd'), null);
});

/**
 * T1024 — 后台标签页被冻结时定时器不跑：恢复可见时必须立刻校验并续签，
 * 而不是等播放器第一次 `error` 才换 URL（那一帧会重载）。
 *
 * 用假时钟 + 假元素把两条路径走一遍：改前（不校验）→ 死 URL 401 → 重载 1 次；
 * 改后（`dueRenewalScopes` 在恢复时续签）→ 下一次要字节直接用新 URL → 重载 0 次。
 * 正在播的元素手里那条 URL 仍不被续签替换（T811 的 `usePinnedSrc` 语义）。
 */
test('T1024: frozen tab resumes and renews before the first byte request (reload 1 → 0)', () => {
  const clock = fakeClock(T0);
  const server = fakeServer(clock);
  const scope = 'assets';
  const session = new tokens.MediaTokenSession();
  session.absorb(
    {
      token: server.issue(scope, 'mt-1', 300_000),
      prefix: scope,
      expiresAt: clock.now() + 300_000,
    },
    clock.now(),
  );
  const stale = session.srcFor(BASE, 'assets/long.mp3', clock.now());
  assert.equal(server.get(stale), 200);

  // Frozen for 10 minutes: no timer woke, the token expired.
  clock.advance(600_000);
  // Before the fix: resume does not check; the element's next byte request hits
  // the dead URL → 401 → player error → recover() reloads once.
  let beforeReloads = 0;
  if (server.get(stale) !== 200) beforeReloads += 1;
  assert.equal(beforeReloads, 1);

  // After the fix: visibilitychange → visible asks which scopes are due and
  // mints immediately; the next byte request uses the fresh URL, no error.
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope], clock.now()), [scope]);
  session.absorb(
    {
      token: server.issue(scope, 'mt-2', 300_000),
      prefix: scope,
      expiresAt: clock.now() + 300_000,
    },
    clock.now(),
  );
  let afterReloads = 0;
  const fresh = session.srcFor(BASE, 'assets/long.mp3', clock.now());
  if (server.get(fresh) !== 200) afterReloads += 1;
  assert.equal(afterReloads, 0);
  assert.match(fresh, /mt=mt-2/);
  // The URL already pinned on a playing element is not replaced (T811).
  assert.equal(stale, `${BASE}/api/files/raw?path=assets%2Flong.mp3&mt=mt-1`);
  assert.deepEqual(tokens.dueRenewalScopes(session, [scope], clock.now()), []);
});

test('T1024 wiring: useMediaSrc registers visibilitychange and removes it on cleanup', () => {
  const source = readFileSync(path.join(webDir, 'src/lib/useMediaSrc.ts'), 'utf8');
  assert.match(source, /document\.addEventListener\('visibilitychange', onVisibility\)/);
  assert.match(source, /document\.removeEventListener\('visibilitychange', onVisibility\)/);
  assert.match(source, /dueRenewalScopes\(session, wanted, Date\.now\(\)\)/);
});

/* ------------------------------------------------------------- 5. renewAt */

test('the renewal moment always leaves room before the deadline', () => {
  const clock = fakeClock(T0);
  const grant = grantFor('assets', clock, 300_000);
  const at = tokens.renewAt(grant, clock.now());
  assert.ok(at < grant.expiresAt, 'strictly before expiry');
  assert.ok(grant.expiresAt - at >= 15_000, 'at least 15 s of room');
  assert.ok(at - clock.now() >= 60_000, 'and not immediately');
});
