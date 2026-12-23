#!/usr/bin/env node
/**
 * T1353 — static H5 share pages for the two web-runnable NGE visual games.
 *
 *   node apps/web/scripts/game-share-pages.test.mjs
 *
 * Pins:
 *   1. `apps/web/public/game/zhaoyun.html` and `blocks.html` exist as complete
 *      standalone HTML documents (inline CSS, zh-CN, no framework);
 *   2. title / description / canonical / Open Graph / Twitter card are complete
 *      and consistent with the visual cards in
 *      `apps/mobile/src/entertainment/visual.ts` and the share mapping in
 *      `apps/web/src/lib/entertainment/ngeWebPlayer.ts`;
 *   3. `og:image` points at the deployed brand image, and the local
 *      `public/brand/og-image-1200x630.png` exists, is ≤ 32 KiB and is a real
 *      1200×630 PNG;
 *   4. the Cloudflare Web Analytics beacon is present with the nini token;
 *   5. the game iframe loads `/games/nge/web/index.html?pack=<pack>&mode=play`
 *      full-screen on a pure black page, with a `<noscript>` 「开始游戏」 fallback;
 *      the iframe is `position: fixed; inset: 0; width/height: 100%` with no
 *      9:16 box, so once the runtime export carries `viewport-fit=cover` +
 *      fullscreen CSS (T1354, build-web-runtime.sh post-process) the shared
 *      page fills the screen edge-to-edge without any change here;
 *   6. the floating bar matches T1352/T1355 (top edge, exit / share, 5 s
 *      auto-hide, hides on interaction with the same-origin game frame,
 *      iframe `load` re-shows the bar and restarts the timer, and a visible
 *      three-dot reveal pill below the safe area) and the WeChat JS-SDK is
 *      only loaded inside `MicroMessenger`.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const repoRoot = path.resolve(webRoot, '..', '..');
const publicDir = path.join(webRoot, 'public');
const gameDir = path.join(publicDir, 'game');
const mobileVisualSource = readFileSync(
  path.join(repoRoot, 'apps/mobile/src/entertainment/visual.ts'),
  'utf8',
);
const webPlayerSource = readFileSync(
  path.join(webRoot, 'src/lib/entertainment/ngeWebPlayer.ts'),
  'utf8',
);

const ORIGIN = 'https://nini.flygpt.cc';
const OG_IMAGE = `${ORIGIN}/brand/og-image-1200x630.png`;
const CF_BEACON =
  '<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\'{"token": "a90a214e0bc64ffe84a59f7c7497dccf"}\'></script>';

const PAGES = [
  {
    slug: 'zhaoyun.html',
    packId: 'com.nini.game.zhaoyun-rescue',
    title: '常山赵子龙·单骑救主',
    description: '长坂坡横版动作闯关 · Hard Techno 音效',
  },
  {
    slug: 'blocks.html',
    packId: 'com.nini.demo.blocks',
    title: '方块演示（2D）',
    description: 'NGE 2D 数据驱动演示包',
  },
  {
    slug: 'tank.html',
    packId: 'com.nini.game.copper-bay',
    title: 'Copper Bay · 铜湾坦克战',
    description: '5v5 团队死斗 · 3D 坦克大战',
  },
];

function loadPage(page) {
  const file = path.join(gameDir, page.slug);
  return { file, html: existsSync(file) ? readFileSync(file, 'utf8') : '' };
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `<meta property|name="key" content="value">` regardless of attribute order. */
function metaContent(html, attr, key) {
  const tag = new RegExp(`<meta\\b[^>]*\\b${attr}="${escapeRe(key)}"[^>]*>`, 'i').exec(html);
  if (!tag) return null;
  const content = /\bcontent="([^"]*)"/i.exec(tag[0]);
  return content ? content[1] : null;
}

test('share pages exist as complete standalone HTML documents', () => {
  for (const page of PAGES) {
    const { file, html } = loadPage(page);
    assert.ok(existsSync(file), `apps/web/public/game/${page.slug} must exist`);
    assert.ok(html.length > 2000, `${page.slug} is a real page, not a stub`);
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<html lang="zh-CN">/);
    assert.match(html, /<meta charset="utf-8" \/>/);
    assert.match(
      html,
      /<meta\s+name="viewport"\s+content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover"\s*\/>/,
    );
    // No framework / external stylesheet / font / image dependencies.
    assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
    assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|@font-face/i);
    assert.doesNotMatch(html, /<img\b/i);
    assert.doesNotMatch(
      html,
      /<script[^>]+src="(?!https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js")/i,
    );
  }
});

test('title, description, canonical and Open Graph / Twitter card are complete', () => {
  for (const page of PAGES) {
    const { html } = loadPage(page);
    const canonical = `${ORIGIN}/game/${page.slug}`;

    assert.ok(
      html.includes(`<title>${page.title}</title>`),
      `${page.slug} title must be ${page.title}`,
    );
    assert.equal(metaContent(html, 'name', 'description'), page.description);
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}" />`));

    assert.equal(metaContent(html, 'property', 'og:type'), 'website');
    assert.equal(metaContent(html, 'property', 'og:site_name'), 'Nini');
    assert.equal(metaContent(html, 'property', 'og:locale'), 'zh_CN');
    assert.equal(metaContent(html, 'property', 'og:title'), page.title);
    assert.equal(metaContent(html, 'property', 'og:description'), page.description);
    assert.equal(metaContent(html, 'property', 'og:url'), canonical);
    assert.equal(metaContent(html, 'property', 'og:image'), OG_IMAGE);
    assert.equal(metaContent(html, 'property', 'og:image:width'), '1200');
    assert.equal(metaContent(html, 'property', 'og:image:height'), '630');
    assert.equal(metaContent(html, 'property', 'og:image:type'), 'image/png');

    assert.equal(metaContent(html, 'name', 'twitter:card'), 'summary_large_image');
    assert.equal(metaContent(html, 'name', 'twitter:title'), page.title);
    assert.equal(metaContent(html, 'name', 'twitter:description'), page.description);
    assert.equal(metaContent(html, 'name', 'twitter:image'), OG_IMAGE);
  }
});

test('og:image asset exists, is ≤ 32 KiB and is a 1200×630 PNG', () => {
  const file = path.join(publicDir, 'brand/og-image-1200x630.png');
  assert.ok(existsSync(file), 'apps/web/public/brand/og-image-1200x630.png must exist');
  const bytes = readFileSync(file);
  assert.ok(bytes.length <= 32768, `og image must be <= 32768 bytes (got ${bytes.length})`);
  assert.equal(statSync(file).size, bytes.length);
  // PNG signature + IHDR width/height (big-endian).
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(bytes.readUInt32BE(16), 1200);
  assert.equal(bytes.readUInt32BE(20), 630);
});

test('Cloudflare Web Analytics beacon carries the nini token on every page', () => {
  for (const page of PAGES) {
    const { html } = loadPage(page);
    assert.ok(html.includes(CF_BEACON), `${page.slug} must carry the exact CF beacon tag`);
    assert.equal((html.match(/beacon\.min\.js/g) ?? []).length, 1);
    assert.equal((html.match(/a90a214e0bc64ffe84a59f7c7497dccf/g) ?? []).length, 1);
  }
});

test('full-screen iframe loads the runtime pack on a black page with a noscript fallback', () => {
  for (const page of PAGES) {
    const { html } = loadPage(page);
    const runtime = `/games/nge/web/index.html?pack=${page.packId}&mode=play`;

    assert.match(html, /<iframe\b[^>]*\bid="game"[^>]*>/);
    assert.ok(html.includes(`src="${runtime}"`), `${page.slug} iframe src must be ${runtime}`);
    assert.ok(html.includes(`title="${page.title}"`), 'iframe title must match the page title');
    assert.match(html, /allow="autoplay; fullscreen"/);
    assert.match(html, /\ballowfullscreen\b/);
    assert.match(
      html,
      /style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0; background: #000"/,
    );

    // Pure black, full-screen, no scroll / overscroll bounce.
    assert.match(
      html,
      /html,\s*\n\s*body \{\s*\n\s*margin: 0;\s*\n\s*width: 100%;\s*\n\s*height: 100%;\s*\n\s*background: #000;\s*\n\s*overflow: hidden;\s*\n\s*overscroll-behavior: none;/,
    );
    assert.match(
      html,
      /#game \{\s*\n\s*position: fixed;\s*\n\s*inset: 0;\s*\n\s*width: 100%;\s*\n\s*height: 100%;\s*\n\s*border: 0;\s*\n\s*background: #000;/,
    );
    // T1354: the shared page must not reintroduce a 9:16 / aspect-ratio box —
    // it relies on the runtime export filling the iframe edge-to-edge.
    assert.equal(
      /#game \{[^}]*aspect-ratio|letterbox/i.test(html),
      false,
      `${page.slug} iframe must stay full-viewport (no 9:16 letterbox)`,
    );

    // T1377: portrait phones get a clear rotate-to-landscape hint that never
    // blocks the game iframe (pointer-events: none) and is hidden on desktop.
    assert.match(
      html,
      /<p class="rotate-hint" role="status">请横屏游玩 · Rotate to landscape<\/p>/,
    );
    assert.match(
      html,
      /\.rotate-hint \{[^}]*pointer-events: none;[^}]*display: none;/,
    );
    assert.match(
      html,
      /@media \(orientation: portrait\) and \(max-width: 900px\) \{[^}]*\.rotate-hint \{\s*display: block;/,
    );

    // Without JS (or if the iframe fails), a direct 「开始游戏」 link is offered.
    assert.match(
      html,
      new RegExp(
        `<noscript>[\\s\\S]*?<a href="${escapeRe(runtime)}">开始游戏</a>[\\s\\S]*?</noscript>`,
      ),
    );
  }
});

test('T1352/T1355-style floating bar: top edge, exit / share, 5 s auto-hide, visible reveal pill', () => {
  for (const page of PAGES) {
    const { html } = loadPage(page);

    assert.match(html, /<header id="bar" class="bar">/);
    assert.match(html, /<button id="exit" type="button" aria-label="退出">退出<\/button>/);
    assert.match(html, /<span class="title">[^<]+<\/span>/);
    assert.match(html, /<button id="share" type="button" aria-label="分享">分享<\/button>/);
    // T1355: visible three-dot pill inside the reveal button.
    assert.match(
      html,
      /<button id="reveal" class="reveal" type="button" aria-label="显示控制栏" hidden><span class="reveal-dots" aria-hidden="true"><span><\/span><span><\/span><span><\/span><\/span><\/button>/,
    );

    // Pinned to the very top edge, translucent capsule, 44px targets.
    assert.match(
      html,
      /\.bar \{[^}]*top: 4px;[^}]*left: 8px;[^}]*right: 8px;[^}]*min-height: 44px;[^}]*border-radius: 999px;[^}]*background: rgba\(0, 0, 0, 0\.55\);/,
    );
    assert.match(html, /\.bar button \{[^}]*min-height: 44px;[^}]*min-width: 44px;/);
    // Reveal handle sits below the safe area, 120x44 hit area + 48x22 pill.
    assert.match(
      html,
      /\.reveal \{[^}]*top: calc\(env\(safe-area-inset-top, 0px\) \+ 4px\);[^}]*width: 120px;[^}]*height: 44px;[^}]*background: transparent;/,
    );
    assert.match(html, /\.reveal\[hidden\]\s*\{\s*display: none;\s*\}/);
    assert.match(
      html,
      /\.reveal-dots \{[^}]*width: 48px;[^}]*height: 22px;[^}]*border-radius: 999px;[^}]*border: 1px solid rgba\(255, 255, 255, 0\.28\);[^}]*background: rgba\(0, 0, 0, 0\.55\);/,
    );
    assert.match(
      html,
      /\.reveal-dots span \{[^}]*width: 4px;[^}]*height: 4px;[^}]*border-radius: 50%;[^}]*background: rgba\(255, 255, 255, 0\.85\);/,
    );

    // 5 s auto-hide + interaction inside the same-origin game iframe hides it.
    assert.match(
      html,
      /setTimeout\(function \(\) \{[\s\S]{0,120}hideBar\(\);[\s\S]{0,40}\}, 5000\)/,
    );
    assert.match(html, /var doc = frame\.contentDocument;/);
    assert.match(html, /doc\.addEventListener\('pointerdown', hideBar, true\);/);
    assert.match(html, /doc\.addEventListener\('touchstart', hideBar, true\);/);
    assert.match(html, /doc\.addEventListener\('keydown', hideBar, true\);/);
    assert.match(
      html,
      /frame\.addEventListener\('load', function \(\) \{\s*\n\s*bindFrame\(\);\s*\n\s*showBar\(\);/,
    );
    assert.match(html, /reveal\.addEventListener\('click', showBar\);/);

    // Exit: back when there is history, otherwise the site root.
    assert.match(html, /if \(history\.length > 1\) history\.back\(\);/);
    assert.match(html, /else location\.href = '\/';/);

    // Share: Web Share API, falling back to clipboard + toast.
    assert.match(
      html,
      /navigator\s*\.share\(\{ title: document\.title, text: description, url: location\.href \}\)/,
    );
    assert.match(html, /navigator\.clipboard\.writeText\(link\)/);
    assert.match(html, /showToast\('已复制分享链接'\)/);
    assert.match(html, /id="toast" class="toast" role="status" aria-live="polite"/);
  }
});

test('WeChat JS-SDK card pinning loads only inside MicroMessenger', () => {
  for (const page of PAGES) {
    const { html } = loadPage(page);
    const guard = html.indexOf('if (!/MicroMessenger/i.test(navigator.userAgent)) return;');
    const sdk = html.indexOf("s.src = 'https://res.wx.qq.com/open/js/jweixin-1.6.0.js';");
    assert.ok(guard > 0, `${page.slug} must guard on MicroMessenger`);
    assert.ok(sdk > guard, 'the WeChat SDK URL must only be assigned after the guard');
    // Never a static <script src=...> to the WeChat SDK.
    assert.equal((html.match(/<script[^>]+src="https:\/\/res\.wx\.qq\.com/g) ?? []).length, 0);
    assert.ok(html.includes('res.wx.qq.com/open/js/jweixin-1.6.0.js'));
    assert.ok(html.includes("var link = location.href.split('#')[0];"));
    assert.match(
      html,
      /fetch\('\/wx\/jsconfig\?url=' \+ encodeURIComponent\(link\), \{ cache: 'no-store' \}\)/,
    );
    assert.match(
      html,
      /wx\.config\(\{[\s\S]{0,300}appId: cfg\.appId,[\s\S]{0,200}timestamp: cfg\.timestamp,[\s\S]{0,120}nonceStr: cfg\.nonceStr,[\s\S]{0,120}signature: cfg\.signature,[\s\S]{0,200}jsApiList: \['updateAppMessageShareData', 'updateTimelineShareData'\]/,
    );
    assert.match(
      html,
      /wx\.ready\(function \(\) \{[\s\S]{0,300}title: document\.title,[\s\S]{0,120}desc: meta\('description'\),[\s\S]{0,120}link: link,[\s\S]{0,120}imgUrl: meta\('og:image'\)/,
    );
    assert.match(html, /wx\.updateAppMessageShareData\(card\)/);
    assert.match(html, /wx\.updateTimelineShareData\(\{/);
    assert.match(html, /\.catch\(function \(\) \{\}\);/);
  }
});

test('share mapping matches visual.ts cards and the web player mapping', () => {
  assert.match(
    mobileVisualSource,
    /export const NGE_SHARE_BASE = 'https:\/\/nini\.flygpt\.cc\/game';/,
  );
  assert.match(webPlayerSource, /const NGE_SHARE_FALLBACK_ORIGIN = 'https:\/\/nini\.flygpt\.cc';/);
  for (const page of PAGES) {
    assert.ok(
      mobileVisualSource.includes(`'${page.packId}': '${page.slug}'`),
      `visual.ts mapping must contain ${page.packId} -> ${page.slug}`,
    );
    assert.ok(
      webPlayerSource.includes(`'${page.packId}': '${page.slug}'`),
      `ngeWebPlayer.ts mapping must contain ${page.packId} -> ${page.slug}`,
    );
    assert.ok(
      mobileVisualSource.includes(`title: '${page.title}'`),
      `visual.ts card title must be ${page.title}`,
    );
    assert.ok(
      mobileVisualSource.includes(`oneLiner: '${page.description}'`),
      `visual.ts card oneLiner must be ${page.description}`,
    );
  }
  // vr-screen is PICO / desktop only and must not have a share page.
  assert.equal(existsSync(path.join(gameDir, 'vr-screen.html')), false);
  assert.equal(mobileVisualSource.includes("com.nini.demo.vr-screen':"), false);
  assert.equal(webPlayerSource.includes("com.nini.demo.vr-screen':"), false);
});
