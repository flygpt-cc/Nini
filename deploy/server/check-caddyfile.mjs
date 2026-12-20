#!/usr/bin/env node
/**
 * `deploy/server/check-caddyfile.mjs` — repeatable checks for the production
 * Caddyfile (T1336: public share links under https://nini.flygpt.cc/s/<id>).
 *
 * The production Caddyfile is not covered by `scripts/gate.sh` (deploy/* is
 * exempt there), so this script is the gate for the /s/<id> share route:
 *
 *   node deploy/server/check-caddyfile.mjs [path/to/Caddyfile] [--static-only]
 *
 * Layers, cheapest first:
 *   1. static text assertions  — always runs, no Docker, no network. Pins the
 *      share regex, the TOS object key / Host header, header set, route order
 *      (share before SPA fallback), and that no AK/SK or relay proxy is added.
 *   2. `caddy validate`        — runs the real Caddyfile inside caddy:2.8-alpine
 *      with throwaway self-signed certs for the unrelated api.flygpt.cc site.
 *   3. `caddy adapt` JSON      — asserts the adapted route order, match,
 *      rewrite, upstream TLS + Host override, and the untouched relay route.
 *   4. runtime routing         — feeds the adapted production config to a real
 *      Caddy container (TLS/ACME disabled, upstream rewritten to a local fake
 *      TOS) and drives HTTP requests:
 *        /s/<22 id>        -> 200, TOS sees GET /shares/<id>.html with
 *                             Host=<bucket host>, security headers present,
 *                             query string stripped
 *        /s/<22 unknown>   -> 404 (TOS 404 passes through; NOT index.html)
 *        /s/test           -> 404 (not a 22-char id, not the SPA)
 *        /                 -> 200 index.html, no-cache, outer headers intact
 *        /dl/missing       -> 404, /dl/real.bin -> 200 immutable
 *        /assets/app.js    -> 200 immutable
 *        /projects/1       -> 200 index.html (SPA fallback still works)
 *        Host demo.flygpt.cc -> 301 redirect unchanged
 *
 * Layers 2–4 are skipped with a SKIP line when Docker / the caddy image /
 * openssl are unavailable, but exit status stays 0 only if layer 1 passed.
 * Pass `--static-only` to skip Docker on purpose.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const STATIC_ONLY = args.includes('--static-only');
const caddyfilePath = resolve(args.find((a) => !a.startsWith('--')) ?? join(HERE, 'Caddyfile'));

const TOS_HOST = 'ark-auto-2106839359-cn-beijing-default-3203fef0ae0f0865.tos-cn-beijing.volces.com';
const SHARE_ID = 'AAAAAAAAAAAAAAAAAAAAAA'; // 22 chars
const MISSING_ID = 'BBBBBBBBBBBBBBBBBBBBBB'; // 22 chars, fake TOS answers 404
// Share-page CSP: static HTML/styles, plus the WeChat-only card helper (one
// inline script that loads res.wx.qq.com's jweixin and fetches /wx/jsconfig).
const SHARE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; " +
  "script-src 'unsafe-inline' https://res.wx.qq.com; connect-src 'self'";
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

// ------------------------------------------------------------ 1. static text

const src = await (await import('node:fs/promises')).readFile(caddyfilePath, 'utf8');

/** Extract the body of a top-level block `name { ... }` (balanced braces). */
function block(needle) {
  const start = src.indexOf(needle);
  assert.notEqual(start, -1, `missing block: ${needle}`);
  const open = src.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced braces in block ${needle}`);
}

const nini = block('nini.flygpt.cc {');
const relay = block('relay.flygpt.cc {');
const demo = block('demo.flygpt.cc {');

/** Body of `handle @<name> { ... }` inside the nini site (balanced braces). */
function handleBody(name) {
  const open = nini.indexOf(`handle @${name} {`);
  assert.notEqual(open, -1, `missing handle @${name}`);
  let depth = 0;
  for (let i = nini.indexOf('{', open); i < nini.length; i += 1) {
    if (nini[i] === '{') depth += 1;
    else if (nini[i] === '}') {
      depth -= 1;
      if (depth === 0) return nini.slice(nini.indexOf('{', open) + 1, i);
    }
  }
  throw new Error(`unbalanced braces in handle @${name}`);
}

check('Caddyfile braces are balanced', () => {
  let depth = 0;
  for (const ch of src) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    assert.ok(depth >= 0, 'closing brace without opener');
  }
  assert.equal(depth, 0);
});

check('share route matches only a 22-char id', () => {
  assert.match(nini, /@share\s+path_regexp\s+share\s+\^\/s\/\(\[A-Za-z0-9_-\]\{22\}\)\$/);
});

check('share handle rewrites to /shares/<id>.html (query stripped)', () => {
  assert.match(nini, /rewrite\s+\*\s+\/shares\/\{re\.share\.1\}\.html\?/);
});

check('share handle proxies HTTPS to the TOS bucket host with Host override', () => {
  assert.ok(nini.includes(`reverse_proxy https://${TOS_HOST}`), 'upstream must be TOS https');
  assert.ok(
    nini.includes(`header_up Host ${TOS_HOST}`),
    'Host header must be the bucket TOS domain',
  );
});

check('share response carries the read-only security headers', () => {
  for (const [name, pattern] of [
    ['X-Robots-Tag', /X-Robots-Tag\s+"noindex, nofollow"/],
    ['X-Content-Type-Options', /X-Content-Type-Options\s+nosniff/],
    ['X-Frame-Options', /X-Frame-Options\s+DENY/],
    ['Referrer-Policy', /Referrer-Policy\s+no-referrer/],
    ['Content-Security-Policy', new RegExp(`Content-Security-Policy\\s+"${escapeRe(SHARE_CSP)}"`)],
  ]) {
    assert.match(nini, pattern, `missing ${name}`);
  }
});

check('route order: share before SPA fallback, malformed /s 404 before fallback', () => {
  const shareAt = nini.indexOf('handle @share {');
  const shareBadAt = nini.indexOf('handle @share_bad {');
  const dlAt = nini.indexOf('handle @dl {');
  const ngeAt = nini.indexOf('handle @nge {');
  const wxAt = nini.indexOf('handle @wx {');
  const fallbackAt = nini.indexOf('try_files {path} /index.html');
  assert.ok(
    shareAt > 0 && shareBadAt > 0 && dlAt > 0 && ngeAt > 0 && wxAt > 0 && fallbackAt > 0,
    'expected handles present',
  );
  assert.ok(wxAt < fallbackAt, '@wx handle must precede SPA fallback');
  assert.ok(shareAt < fallbackAt, '@share handle must precede SPA fallback');
  assert.ok(shareBadAt < fallbackAt, '@share_bad handle must precede SPA fallback');
  assert.ok(dlAt < fallbackAt, '@dl handle must precede SPA fallback');
  assert.ok(ngeAt < fallbackAt, '@nge handle must precede SPA fallback');
  assert.match(nini, /@share_bad\s+path_regexp\s+share_bad\s+\^\/s\(\?:\/\.\*\)\?\$/);
  assert.match(nini, /handle @share_bad \{\s*respond "Not Found" 404\s*\}/);
});

check('NGE web runtime is same-origin embeddable and has no SPA fallback', () => {
  assert.match(nini, /@nge\s+path\s+\/games\/nge\/web\/\*/);
  const open = nini.indexOf('handle @nge {');
  assert.ok(open > 0, 'handle @nge missing');
  // balanced-brace body of the handle block
  let depth = 0;
  let body = null;
  for (let i = nini.indexOf('{', open); i < nini.length; i += 1) {
    if (nini[i] === '{') depth += 1;
    else if (nini[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        body = nini.slice(nini.indexOf('{', open) + 1, i);
        break;
      }
    }
  }
  assert.ok(body !== null, 'unbalanced handle @nge braces');
  assert.match(body, /-X-Frame-Options/);
  assert.match(body, /Content-Security-Policy\s+"frame-ancestors 'self'"/);
  assert.match(body, /Cache-Control\s+"no-cache, must-revalidate"/);
  assert.match(body, /file_server/);
  assert.ok(!body.includes('try_files'), '@nge must not fall back to index.html');
  // the outer global header still denies framing for everything else
  assert.match(nini, /X-Frame-Options DENY/);
});

check('@wx proxies only /wx/jsconfig to relay; relay route untouched', () => {
  assert.match(nini, /@wx\s+path\s+\/wx\/jsconfig\b/);
  assert.ok(
    nini.indexOf('handle @wx {') < nini.indexOf('try_files {path} /index.html'),
    '@wx handle must precede SPA fallback',
  );
  const wx = handleBody('wx');
  assert.match(wx, /reverse_proxy\s+127\.0\.0\.1:4097/);
  assert.ok(!wx.includes('try_files'), '@wx must not fall back to index.html');
  // every mention of the relay port in the nini site lives inside that one handle
  assert.equal(
    (nini.match(/4097/g) ?? []).length,
    (wx.match(/4097/g) ?? []).length,
    'only handle @wx may reach the relay (4097)',
  );
  assert.ok(!/relay\.flygpt\.cc/.test(nini.slice(0, nini.indexOf('{'))), 'nini block must not mention relay host');
  assert.match(relay, /reverse_proxy\s+127\.0\.0\.1:4097/);
  assert.match(relay, /flush_interval\s+-1/);
  // /wx/jsconfig is nini.flygpt.cc only; the relay host must not also sign URLs.
  assert.match(relay, /@wx\s+path\s+\/wx\/jsconfig\b/);
  assert.match(relay, /respond\s+@wx\s+404/);
});

check('existing /dl, /assets, index.html and global headers preserved', () => {
  assert.match(nini, /@assets\s+path\s+\/assets\/\*/);
  assert.match(nini, /@dl\s+path\s+\/dl\/\*/);
  assert.match(nini, /@shell\s+path\s+\/\s+\/index\.html/);
  assert.match(nini, /header @assets Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(nini, /header @dl Cache-Control "public, max-age=31536000, immutable"/);
  assert.match(nini, /header @shell Cache-Control "no-cache, must-revalidate"/);
  assert.match(nini, /Referrer-Policy\s+strict-origin-when-cross-origin/);
});

check('other domains preserved (demo redirect, relay, api)', () => {
  assert.match(demo, /redir\s+https:\/\/nini\.flygpt\.cc\/\?mock=1\{uri\}\s+permanent/);
  assert.match(src, /api\.flygpt\.cc\s*\{/);
  assert.match(src, /reverse_proxy\s+https:\/\/127\.0\.0\.1:8443/);
});

check('no credentials and no bucket public-read tricks in the Caddyfile', () => {
  assert.ok(!/\bAK[A-Z]{2}[A-Za-z0-9]{10,}/.test(src), 'looks like an access key id');
  assert.ok(!/secret|SecretAccessKey|X-Tos-Authorization|X-Tos-Credential/i.test(src), 'credentials must not be in Caddyfile');
});

if (STATIC_ONLY) {
  console.log(`\nstatic checks passed: ${passed} (runtime skipped: --static-only)`);
  process.exit(0);
}

// ------------------------------------------------------------ docker helpers

function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', timeout: 120_000, ...opts });
  if (r.error) return { status: -1, stdout: '', stderr: String(r.error) };
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const docker = run('docker', ['info']);
if (docker.status !== 0) {
  console.log(`SKIP docker layers (docker unavailable): ${docker.stderr.trim().split('\n')[0]}`);
  console.log(`\nstatic checks passed: ${passed}`);
  process.exit(0);
}

let image = 'caddy:2.8-alpine';
if (run('docker', ['image', 'inspect', image]).status !== 0) {
  image = 'caddy:2-alpine';
  if (run('docker', ['image', 'inspect', image]).status !== 0) {
    console.log(`SKIP docker layers (no local caddy image; docker pull is not run here)`);
    console.log(`\nstatic checks passed: ${passed}`);
    process.exit(0);
  }
}

// Docker Desktop on macOS only bind-mounts shared paths (not /var/folders), so
// scratch files live under the user's cache dir instead of os.tmpdir().
const scratchRoot = join(homedir(), '.cache');
mkdirSync(scratchRoot, { recursive: true });
const tmp = mkdtempSync(join(scratchRoot, 'nini-caddy-check-'));
const certDir = join(tmp, 'certs');
const dataDir = join(tmp, 'data');
const webDir = join(tmp, 'web');
const tosRequests = [];
const relayRequests = [];
let fakeTos;
let fakeRelay;
let caddyContainer = null;
let caddyPort = null;

function fakeTosServer() {
  return new Promise((resolveServer) => {
    fakeTos = createServer((req, res) => {
      tosRequests.push({ url: req.url, host: req.headers.host });
      if (req.url === `/shares/${SHARE_ID}.html`) {
        const body = '<!doctype html><h1>SHARE-OK</h1><style>p{color:red}</style>';
        // Real TOS replies `Content-Disposition: attachment` for objects with
        // no stored disposition; the fake must do the same or the check can't
        // catch a regression of the Caddy `header_down -Content-Disposition`.
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(body.length),
          'Content-Disposition': 'attachment',
        });
        res.end(body);
      } else if (req.url.startsWith('/shares/')) {
        const body = '<Error><Code>NoSuchKey</Code></Error>';
        res.writeHead(404, { 'Content-Type': 'application/xml', 'Content-Length': String(body.length) });
        res.end(body);
      } else {
        res.writeHead(500, { 'Content-Length': '17' });
        res.end('BAD-UPSTREAM-PATH');
      }
    });
    fakeTos.listen(0, '127.0.0.1', () => resolveServer(fakeTos.address().port));
  });
}

// Stand-in for the relay's `GET /wx/jsconfig` (`nini_relay.wechat`): Caddy must
// forward path + query there unchanged and hand the JSON straight back.
function fakeRelayServer() {
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      relayRequests.push({ url: req.url, host: req.headers.host });
      const body = JSON.stringify({ appId: 'wx-test', url: req.url });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
        'Cache-Control': 'no-store',
      });
      res.end(body);
    });
    fakeRelay = server;
    server.listen(0, '127.0.0.1', () => resolveServer(server.address().port));
  });
}

function httpGet(port, hostHeader, path) {
  return new Promise((resolveReq, rejectReq) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Host: hostHeader, Connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', rejectReq);
    req.setTimeout(5000, () => req.destroy(new Error(`timeout GET ${path}`)));
    req.end();
  });
}

async function waitForPort(port, hostHeader, path) {
  const deadline = Date.now() + 20_000;
  let last;
  while (Date.now() < deadline) {
    try {
      return await httpGet(port, hostHeader, path);
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw last ?? new Error('caddy did not become ready');
}

try {
  mkdirSync(certDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  mkdirSync(join(webDir, 'dl'), { recursive: true });
  mkdirSync(join(webDir, 'games', 'nge', 'web'), { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>index</title>INDEX-SHELL');
  writeFileSync(join(webDir, 'assets', 'app-abc.js'), 'console.log(1)');
  writeFileSync(join(webDir, 'dl', 'real.bin'), 'REAL-DL-BYTES');
  writeFileSync(
    join(webDir, 'games', 'nge', 'web', 'index.html'),
    '<!doctype html><title>nge</title>NGE-WEB-RUNTIME',
  );
  writeFileSync(
    join(webDir, 'games', 'nge', 'web', 'index.wasm'),
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  );

  // -- dummy cert so the untouched api.flygpt.cc TLS block validates ----------
  const openssl = run('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(certDir, 'api.flygpt.cc.key'),
    '-out', join(certDir, 'api.flygpt.cc.fullchain.cer'),
    '-days', '1', '-subj', '/CN=api.flygpt.cc',
  ]);
  const haveCerts = openssl.status === 0;

  // ---------------------------- 2. caddy validate ---------------------------
  if (haveCerts) {
    const r = run('docker', [
      'run', '--rm',
      '-v', `${caddyfilePath}:/etc/caddy/Caddyfile:ro`,
      '-v', `${certDir}:/certs:ro`,
      '-v', `${dataDir}:/data`,
      image, 'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile',
    ]);
    assert.equal(r.status, 0, `caddy validate failed:\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout + r.stderr, /Valid configuration/);
    passed += 1;
    console.log(`ok ${passed} - caddy validate accepts the production Caddyfile`);
  } else {
    console.log('SKIP caddy validate (openssl unavailable for dummy api cert)');
  }

  // ---------------------------- 3. caddy adapt ------------------------------
  const adaptedRun = run('docker', [
    'run', '--rm',
    '-v', `${caddyfilePath}:/etc/caddy/Caddyfile:ro`,
    image, 'caddy', 'adapt', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile',
  ]);
  assert.equal(adaptedRun.status, 0, `caddy adapt failed:\n${adaptedRun.stderr}`);
  const adapted = JSON.parse(adaptedRun.stdout.trim().split('\n').pop());

  const server = adapted.apps.http.servers.srv0;
  const routeFor = (host) => server.routes.find((r) => r.match?.some((m) => m.host?.includes(host)));
  /** Find the nearest route array (at any depth) that holds a route matching pred. */
  const listHolding = (node, pred) => {
    if (Array.isArray(node)) {
      if (node.some(pred)) return node;
      for (const item of node) {
        const hit = listHolding(item, pred);
        if (hit) return hit;
      }
    } else if (node && typeof node === 'object') {
      for (const value of Object.values(node)) {
        const hit = listHolding(value, pred);
        if (hit) return hit;
      }
    }
    return null;
  };
  const relayRoute = routeFor('relay.flygpt.cc');
  const niniRoute = routeFor('nini.flygpt.cc');
  const isShare = (r) => Array.isArray(r?.match) && r.match.some((m) => m.path_regexp?.name === 'share');
  const niniRoutes = listHolding(niniRoute, isShare);
  const shareRoute = niniRoutes?.find(isShare);
  const shareBadRoute = niniRoutes?.find((r) => Array.isArray(r?.match) && r.match.some((m) => m.path_regexp?.name === 'share_bad'));
  const dlRoute = niniRoutes?.find((r) => Array.isArray(r?.match) && r.match.some((m) => m.path?.[0] === '/dl/*') && r.handle?.some((h) => h.handler === 'subroute'));
  const ngeRoute = niniRoutes?.find((r) => Array.isArray(r?.match) && r.match.some((m) => m.path?.[0] === '/games/nge/web/*') && r.handle?.some((h) => h.handler === 'subroute'));
  const fallbackRoute = niniRoutes?.find((r) => r.handle?.some((h) => JSON.stringify(h).includes('try_files')));

  check('adapted relay route is untouched (127.0.0.1:4097), /wx/jsconfig 404 there', () => {
    assert.ok(relayRoute, 'relay route missing');
    const routes = relayRoute.handle[0].routes;
    const rp = routes.map((r) => r.handle?.[0]).find((h) => h?.handler === 'reverse_proxy');
    assert.ok(rp, 'relay reverse_proxy missing');
    assert.equal(rp.upstreams[0].dial, '127.0.0.1:4097');
    assert.equal(rp.flush_interval, -1);
    assert.ok(!rp.match, 'relay reverse_proxy must stay unmatched (all paths)');
    const blockWx = routes.find((r) => JSON.stringify(r).includes('/wx/jsconfig'));
    assert.ok(blockWx, 'relay route must answer /wx/jsconfig itself');
    assert.equal(blockWx.handle?.[0]?.handler, 'static_response');
    assert.equal(String(blockWx.handle[0].status_code), '404');
    assert.ok(
      routes.indexOf(blockWx) < routes.indexOf(routes.find((r) => r.handle?.[0] === rp)),
      '/wx/jsconfig 404 must precede the relay proxy',
    );
  });

  check('adapted share route: regex, order before /dl and SPA fallback', () => {
    assert.ok(shareRoute, '@share route missing');
    assert.deepEqual(shareRoute.match[0].path_regexp, {
      name: 'share',
      pattern: '^/s/([A-Za-z0-9_-]{22})$',
    });
    assert.ok(niniRoutes.indexOf(shareRoute) < niniRoutes.indexOf(dlRoute));
    assert.ok(niniRoutes.indexOf(shareRoute) < niniRoutes.indexOf(fallbackRoute));
    assert.ok(shareBadRoute && niniRoutes.indexOf(shareBadRoute) < niniRoutes.indexOf(fallbackRoute));
    // share_bad is in the same mutual-exclusion group as the other handle blocks
    assert.equal(shareRoute.group, shareBadRoute.group);
    assert.equal(shareBadRoute.handle[0].routes[0].handle[0].handler, 'static_response');
    assert.equal(shareBadRoute.handle[0].routes[0].handle[0].status_code, 404);
  });

  check('adapted share handlers: headers -> rewrite -> TLS reverse_proxy with Host override', () => {
    const inner = shareRoute.handle[0].routes;
    const handlers = inner.flatMap((r) => r.handle);
    const headerH = handlers.find((h) => h.handler === 'headers');
    const rewriteH = handlers.find((h) => h.handler === 'rewrite');
    const proxyH = handlers.find((h) => h.handler === 'reverse_proxy');
    assert.ok(headerH && rewriteH && proxyH, 'missing handler');
    assert.ok(inner.indexOf(inner.find((r) => r.handle.includes(rewriteH))) < inner.indexOf(inner.find((r) => r.handle.includes(proxyH))));
    const set = headerH.response.set;
    assert.deepEqual(set['X-Robots-Tag'], ['noindex, nofollow']);
    assert.deepEqual(set['X-Content-Type-Options'], ['nosniff']);
    assert.deepEqual(set['X-Frame-Options'], ['DENY']);
    assert.deepEqual(set['Referrer-Policy'], ['no-referrer']);
    assert.deepEqual(set['Content-Security-Policy'], [SHARE_CSP]);
    assert.equal(rewriteH.uri, '/shares/{http.regexp.share.1}.html?');
    assert.equal(proxyH.upstreams[0].dial, `${TOS_HOST}:443`);
    assert.equal(proxyH.transport.protocol, 'http');
    assert.ok(proxyH.transport.tls, 'TOS upstream must use TLS');
    assert.deepEqual(proxyH.headers.request.set.Host, [TOS_HOST]);
    // TOS defaults to `attachment`; the share proxy must strip it so browsers render the HTML.
    assert.ok(
      (proxyH.headers.response.delete ?? []).includes('Content-Disposition'),
      'reverse_proxy must delete the upstream Content-Disposition header',
    );
  });

  check('adapted nini site: only /wx/jsconfig reaches relay (4097)', () => {
    assert.ok(!JSON.stringify(niniRoute).includes('relay.flygpt.cc'), 'nini route must not reference relay host');
    const wxRoute = niniRoutes?.find((r) => JSON.stringify(r).includes('/wx/jsconfig'));
    assert.ok(wxRoute, '@wx route missing');
    assert.ok(niniRoutes.indexOf(wxRoute) < niniRoutes.indexOf(fallbackRoute), '@wx must precede SPA fallback');
    assert.ok(JSON.stringify(wxRoute).includes('127.0.0.1:4097'), '@wx must proxy to the relay');
    const others = JSON.stringify(niniRoutes.filter((r) => r !== wxRoute));
    assert.ok(!others.includes('4097'), 'only /wx/jsconfig may reach the relay');
  });

  check('adapted NGE web route: delete X-Frame-Options, frame-ancestors self, file_server before fallback', () => {
    assert.ok(ngeRoute, '@nge route missing');
    assert.ok(niniRoutes.indexOf(ngeRoute) < niniRoutes.indexOf(fallbackRoute), '@nge must precede SPA fallback');
    const inner = ngeRoute.handle[0].routes;
    const handlers = inner.flatMap((r) => r.handle);
    const headerH = handlers.find((h) => h.handler === 'headers');
    const fileH = handlers.find((h) => h.handler === 'file_server');
    assert.ok(headerH && fileH, '@nge needs headers + file_server');
    assert.ok(ngeRoute.match[0].path.includes('/games/nge/web/*'));
    assert.ok((headerH.response.delete ?? []).includes('X-Frame-Options'), 'must delete outer X-Frame-Options');
    assert.deepEqual(headerH.response.set['Content-Security-Policy'], ["frame-ancestors 'self'"]);
    assert.deepEqual(headerH.response.set['Cache-Control'], ['no-cache, must-revalidate']);
    assert.ok(!JSON.stringify(ngeRoute).includes('try_files'), '@nge must not SPA-fallback');
  });

  // ---------------------------- 4. runtime routing --------------------------
  const tosPort = await fakeTosServer();
  const relayPort = await fakeRelayServer();
  const testCfg = structuredClone(adapted);
  const testServer = testCfg.apps.http.servers.srv0;
  testServer.listen = [':80']; // plain HTTP inside the container: no auto-HTTPS/ACME
  delete testServer.tls_connection_policies;
  delete testCfg.apps.tls;
  const patch = (o) => {
    if (Array.isArray(o)) return o.forEach(patch);
    if (!o || typeof o !== 'object') return;
    if (o.handler === 'reverse_proxy') {
      for (const u of o.upstreams ?? []) {
        if (String(u.dial).includes('tos-cn-beijing.volces.com')) {
          u.dial = `host.docker.internal:${tosPort}`;
          delete o.transport; // fake TOS is plain HTTP; TLS assertion is in layer 3
        }
        if (String(u.dial) === '127.0.0.1:4097') {
          u.dial = `host.docker.internal:${relayPort}`; // fake relay on the host
        }
      }
    }
    Object.values(o).forEach(patch);
  };
  patch(testCfg);
  const testCfgPath = join(tmp, 'caddy-test.json');
  writeFileSync(testCfgPath, JSON.stringify(testCfg, null, 1));

  const name = `t1336-caddy-${process.pid}`;
  caddyContainer = name;
  const runCaddy = run('docker', [
    'run', '-d', '--name', name,
    '--add-host=host.docker.internal:host-gateway',
    '-p', '127.0.0.1::80',
    '-v', `${testCfgPath}:/etc/caddy/caddy.json:ro`,
    '-v', `${webDir}:/srv/nini:ro`,
    '-v', `${dataDir}:/data`,
    image, 'caddy', 'run', '--config', '/etc/caddy/caddy.json',
  ]);
  assert.equal(runCaddy.status, 0, `caddy container failed to start: ${runCaddy.stderr}`);
  const portOut = run('docker', ['port', name, '80/tcp']);
  const m = /:(\d+)\s*$/.exec(portOut.stdout.trim());
  assert.ok(m, `cannot read mapped port: ${portOut.stdout}`);
  caddyPort = Number(m[1]);
  await waitForPort(caddyPort, 'nini.flygpt.cc', '/');

  const shareOk = await httpGet(caddyPort, 'nini.flygpt.cc', `/s/${SHARE_ID}?utm=1`);
  check('GET /s/<22 id> -> 200 from TOS object <id>.html, Host=<bucket>, query stripped', () => {
    assert.equal(shareOk.status, 200);
    assert.match(shareOk.body, /SHARE-OK/);
    const hit = tosRequests.find((r) => r.url === `/shares/${SHARE_ID}.html`);
    assert.ok(hit, `TOS did not see /shares/${SHARE_ID}.html: ${JSON.stringify(tosRequests)}`);
    assert.equal(hit.host, TOS_HOST);
    assert.ok(!tosRequests.some((r) => r.url.includes('?')), 'query string must not reach TOS');
  });

  check('GET /s/<22 id> carries security headers (Referrer-Policy no-referrer wins)', () => {
    const h = shareOk.headers;
    assert.equal(h['x-robots-tag'], 'noindex, nofollow');
    assert.equal(h['x-content-type-options'], 'nosniff');
    assert.equal(h['x-frame-options'], 'DENY');
    assert.equal(h['referrer-policy'], 'no-referrer');
    assert.equal(h['content-security-policy'], SHARE_CSP);
    // TOS sends `attachment`; the browser would download the page instead of rendering it.
    assert.equal(h['content-disposition'], undefined);
  });

  const shareMissing = await httpGet(caddyPort, 'nini.flygpt.cc', `/s/${MISSING_ID}`);
  check('missing share object -> TOS 404 passes through (not index.html)', () => {
    assert.equal(shareMissing.status, 404);
    assert.match(shareMissing.body, /NoSuchKey/);
    assert.ok(!shareMissing.body.includes('INDEX-SHELL'));
  });

  const shareBad = await httpGet(caddyPort, 'nini.flygpt.cc', '/s/test');
  check('malformed /s/test -> 404 (not SPA index.html)', () => {
    assert.equal(shareBad.status, 404);
    assert.ok(!shareBad.body.includes('INDEX-SHELL'));
  });

  const shareUrl = encodeURIComponent(`https://nini.flygpt.cc/s/${SHARE_ID}`);
  const wx = await httpGet(caddyPort, 'nini.flygpt.cc', `/wx/jsconfig?url=${shareUrl}`);
  check('GET /wx/jsconfig -> forwarded to relay with query intact (not SPA index.html)', () => {
    assert.equal(wx.status, 200);
    assert.match(wx.body, /"appId":"wx-test"/);
    assert.equal(wx.headers['cache-control'], 'no-store');
    const hit = relayRequests.find((r) => r.url.startsWith('/wx/jsconfig?'));
    assert.ok(hit, `relay did not see /wx/jsconfig: ${JSON.stringify(relayRequests)}`);
    assert.equal(hit.url, `/wx/jsconfig?url=${shareUrl}`);
    assert.equal(hit.host, 'nini.flygpt.cc');
  });

  const wxRelayHost = await httpGet(caddyPort, 'relay.flygpt.cc', `/wx/jsconfig?url=${shareUrl}`);
  check('GET /wx/jsconfig on relay.flygpt.cc -> 404, never reaches the relay', () => {
    assert.equal(wxRelayHost.status, 404);
    assert.ok(
      !relayRequests.some((r) => r.host === 'relay.flygpt.cc'),
      `relay host must not reach the relay process: ${JSON.stringify(relayRequests)}`,
    );
  });

  const root = await httpGet(caddyPort, 'nini.flygpt.cc', '/');
  check('GET / still serves index.html with no-cache and outer headers', () => {
    assert.equal(root.status, 200);
    assert.match(root.body, /INDEX-SHELL/);
    assert.equal(root.headers['cache-control'], 'no-cache, must-revalidate');
    assert.equal(root.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(root.headers['x-content-type-options'], 'nosniff');
    assert.equal(root.headers['x-frame-options'], 'DENY');
  });

  const dlReal = await httpGet(caddyPort, 'nini.flygpt.cc', '/dl/real.bin');
  const dlMissing = await httpGet(caddyPort, 'nini.flygpt.cc', '/dl/missing');
  check('/dl/* real file 200 immutable, missing 404', () => {
    assert.equal(dlReal.status, 200);
    assert.equal(dlReal.body, 'REAL-DL-BYTES');
    assert.equal(dlReal.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(dlMissing.status, 404);
  });

  const asset = await httpGet(caddyPort, 'nini.flygpt.cc', '/assets/app-abc.js');
  const spa = await httpGet(caddyPort, 'nini.flygpt.cc', '/projects/1');
  check('/assets/* immutable + SPA fallback unchanged', () => {
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(spa.status, 200);
    assert.match(spa.body, /INDEX-SHELL/);
    assert.equal(spa.headers['x-frame-options'], 'DENY');
  });

  const ngeHtml = await httpGet(caddyPort, 'nini.flygpt.cc', '/games/nge/web/index.html');
  const ngeWasm = await httpGet(caddyPort, 'nini.flygpt.cc', '/games/nge/web/index.wasm');
  const ngeMissing = await httpGet(caddyPort, 'nini.flygpt.cc', '/games/nge/web/missing.pck');
  check('/games/nge/web/* embeddable same-origin, no SPA fallback, wasm MIME', () => {
    assert.equal(ngeHtml.status, 200);
    assert.match(ngeHtml.body, /NGE-WEB-RUNTIME/);
    assert.equal(ngeHtml.headers['x-frame-options'], undefined);
    assert.equal(ngeHtml.headers['content-security-policy'], "frame-ancestors 'self'");
    assert.equal(ngeHtml.headers['cache-control'], 'no-cache, must-revalidate');
    assert.equal(ngeWasm.status, 200);
    assert.equal(ngeWasm.headers['content-type'], 'application/wasm');
    assert.equal(ngeWasm.headers['x-frame-options'], undefined);
    assert.equal(ngeMissing.status, 404);
    assert.ok(!ngeMissing.body.includes('INDEX-SHELL'), 'missing runtime file must not fall back to SPA');
  });

  const demoRes = await httpGet(caddyPort, 'demo.flygpt.cc', '/abc');
  check('demo.flygpt.cc redirect unchanged', () => {
    assert.equal(demoRes.status, 301);
    assert.equal(demoRes.headers.location, 'https://nini.flygpt.cc/?mock=1/abc');
  });
} finally {
  if (caddyContainer) run('docker', ['rm', '-f', caddyContainer]);
  if (fakeTos) fakeTos.close();
  if (fakeRelay) fakeRelay.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nall checks passed: ${passed}`);
