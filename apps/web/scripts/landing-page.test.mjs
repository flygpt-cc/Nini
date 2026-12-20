#!/usr/bin/env node
/**
 * Marketing landing page (T1345 → T1346 productized rewrite) — static checks
 * on `apps/web/public/home.html`.
 *
 *   node apps/web/scripts/landing-page.test.mjs
 *
 * Root `/` serves the landing page (Caddy `@home` → `/home.html`) while the
 * console lives under `/console`. The page is copied verbatim from `public/`
 * into `dist/` by Vite, stays offline-openable (inline CSS, no external fonts
 * or CDNs; the only script is the deferred Cloudflare Web Analytics beacon), and
 * its claims come from
 * `docs/marketing/WEBSITE.md` + `docs/brand/POSITIONING-v2.md`.
 *
 * T1346 rewrote the page from a technical whitepaper into a product landing
 * page: user scenarios and benefits lead, engineering internals (`daemon`,
 * `PTY`, `seq`, `sqlite`, relay payloads, E2E/test numbers) are out of the
 * page copy. This file keeps the static/safety floor and asserts the new
 * product structure.
 *
 * T1347 adds the vision / product-panorama section (`#vision`): one private
 * digital-asset service on a personal PC, code agent as the technical base,
 * game/build agents around the PC, new internet model. It stays a vision —
 * the honest note names what ships today and what is still being built.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const publicDir = path.join(webDir, 'public');
const homePath = path.join(publicDir, 'home.html');
const html = existsSync(homePath) ? readFileSync(homePath, 'utf8') : '';
/** Visible copy with tags stripped — used for wording/hook assertions. */
const text = html
  .replace(/<style>[\s\S]*?<\/style>/g, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ');

test('public/home.html exists and is a complete HTML document', () => {
  assert.ok(existsSync(homePath), 'apps/web/public/home.html must exist');
  assert.ok(html.length > 4000, 'landing page is a real page, not a stub');
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<meta charset="UTF-8" \/>/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1\.0" \/>/);
});

test('title, description and Open Graph / Twitter tags are complete', () => {
  assert.match(html, /<title>Nini — Agent 留在你的机器上，会话跟着你走<\/title>/);
  assert.match(html, /<meta\s+name="description"\s+content="[^"]{40,}"/);
  // The description is product language, not the old engineering whitepaper line.
  assert.ok(
    text.includes('coding agent 的随身控制面') || html.includes('coding agent 的随身控制面'),
  );
  assert.ok(!html.includes('本地 daemon 独占会话'));
  for (const property of ['og:title', 'og:description', 'og:url', 'og:image', 'og:type']) {
    assert.match(
      html,
      new RegExp(`<meta\\s+property="${property}"\\s+content="[^"]+"`),
      `missing ${property}`,
    );
  }
  assert.match(html, /property="og:url" content="https:\/\/nini\.flygpt\.cc\/"/);
  assert.match(
    html,
    /property="og:image" content="https:\/\/nini\.flygpt\.cc\/brand\/og-image-1200x630\.png"/,
  );
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /<meta\s+name="twitter:title"\s+content="[^"]+"/);
  assert.match(html, /<meta\s+name="twitter:description"\s+content="[^"]+"/);
});

test('favicon and touch icons point at the existing /brand assets', () => {
  assert.match(
    html,
    /<link rel="icon" href="\/brand\/favicon-32\.png" sizes="32x32" type="image\/png" \/>/,
  );
  assert.match(html, /<link rel="apple-touch-icon" href="\/brand\/apple-touch-icon-180\.png" \/>/);
  assert.match(html, /<link rel="manifest" href="\/brand\/site\.webmanifest" \/>/);
});

test('hero keeps the H1 and leads with product value, trust chips and an approval mockup', () => {
  assert.match(
    html,
    /<h1[^>]*id="hero-title"[^>]*>[\s\S]*Agent 留在你的机器上，[\s\S]*会话跟着你走。[\s\S]*<\/h1>/,
  );
  assert.ok(text.includes('Agent 留在你的机器上，'));
  assert.ok(text.includes('会话跟着你走。'));
  // Product benefit subtitle (POSITIONING-calibrated, no cloud migration).
  assert.ok(text.includes('不用守着电脑，也不用把代码搬到云端'));
  assert.ok(text.includes('不要求你换 agent'));
  // Trust chips.
  for (const chip of ['MIT 开源', '代码留在本机', '中继只看密文', '模型 key 自带']) {
    assert.ok(text.includes(chip), `missing trust chip: ${chip}`);
  }
  // The visual mockup is pure HTML/CSS: same session, waiting approval, phone
  // approval actions that match the real console labels.
  assert.ok(text.includes('等待批准'));
  assert.ok(text.includes('需要你的批准'));
  assert.ok(text.includes('同一场会话 · 进度同步'));
  assert.ok(text.includes('允许'));
  assert.ok(text.includes('本轮都允许'));
  assert.ok(text.includes('更多授权'));
  assert.ok(
    !/<img[^>]+(screenshots|\.png"|\/assets\/)/i.test(html),
    'mockup must not use a screenshot',
  );
  // Real install command stays in the hero.
  assert.ok(
    text.includes(
      'curl -fsSL https://raw.githubusercontent.com/flygpt-cc/Nini/main/scripts/install-cli.sh | bash -s -- --from-git',
    ),
  );
  assert.ok(text.includes('nini serve --detach --workspace ~/code/your-project'));
  assert.ok(text.includes('nini status'));
});

test('scenario pain-point section has the four user-language scene cards', () => {
  assert.match(html, /<section[^>]*id="scenes"/);
  for (const phrase of [
    '长任务跑到一半，你出门了',
    '审批卡着，整件事停在那',
    '电脑不在身边，只想补一句',
    '换台设备，会话又找不到了',
    '任务继续在你自己电脑上跑',
    '会话留在你机器上',
  ]) {
    assert.ok(text.includes(phrase), `missing scenario copy: ${phrase}`);
  }
});

test('vision section sets out the product panorama: private digital assets on a personal PC', () => {
  assert.match(html, /<section[^>]*id="vision"/);
  assert.match(html, /<a href="#vision">愿景<\/a>/, 'nav must link to the vision section');
  assert.ok(text.includes('从一台个人 PC，长出你的私有化数字资产服务'), 'missing vision headline');
  for (const phrase of [
    '私有化数字资产服务',
    '娱乐、创作、智能体对话',
    'code agent 是技术底座',
    'game agent、build agent 等智能体围绕个人 PC',
    '无限生产力',
    '独家内容体验',
    '新的互联网模式',
    // four panorama cards (tag + title)
    'Code Agent · 技术底座',
    'Build Agent / Game Agent · 把想法变成作品',
    '娱乐 · 创作 · 智能体对话 · 私有化数字资产',
    '新的互联网模式 · 围绕个人 PC 的智能体生态',
    // only real, shipped capabilities are cited as the foundation
    'NGE 游戏运行时',
    '常山赵子龙·单骑救主',
    '创作产线',
  ]) {
    assert.ok(text.includes(phrase), `missing vision copy: ${phrase}`);
  }
  // Honest framing: a direction still being built, not a claim that the
  // game/build agent ecosystem already shipped.
  assert.ok(text.includes('这是一条正在构建的路线'));
  assert.ok(text.includes('会逐步长到同一套本机底座上'));
});

test('core experience section presents the three product capabilities', () => {
  assert.match(html, /<section[^>]*id="capabilities"/);
  for (const phrase of [
    '三个改变，干活不再被电脑拴住',
    '人走，任务不走',
    '该问的才问，不打断节奏',
    '在哪都能连，隐私留在你手里',
    '断线重连实测 0 缺帧、0 重复',
    '只批这一次',
    '本轮都允许',
    '本会话都允许',
    '超时不会替你点同意',
    '配对码默认 5 分钟有效',
    '端到端加密',
    '中继只转发密文',
  ]) {
    assert.ok(text.includes(phrase), `missing capability copy: ${phrase}`);
  }
});

test('five clients row renders one card per client with honest status labels', () => {
  assert.match(html, /<section[^>]*id="clients"/);
  assert.ok(text.includes('五个端，同一场会话'));
  for (const client of ['命令行 / 终端界面', '网页控制台', 'iPhone', 'Android', 'macOS 桌面']) {
    assert.ok(text.includes(client), `missing client card: ${client}`);
  }
  for (const status of ['可用', '从源码可用', '开发构建 · 暂无商店包', '调试构建 · 未签名']) {
    assert.ok(text.includes(status), `missing honest status label: ${status}`);
  }
  // No old technology matrix table.
  assert.ok(!/<table\b/i.test(html), 'old five-end technical matrix table must be gone');
  assert.ok(text.includes('Windows 暂未支持'));
});

test('security section keeps the four trust points and honest folded boundaries', () => {
  assert.match(html, /<section[^>]*id="security"/);
  for (const phrase of [
    '代码和密钥留在你手里，边界也写在明面上',
    '代码、文件和模型 key 不离开你的电脑',
    '默认不暴露端口',
    '中继只看到密文',
    'MIT 开源，可自审、可自建',
  ]) {
    assert.ok(text.includes(phrase), `missing security copy: ${phrase}`);
  }
  assert.match(html, /<details class="bounds">/);
  for (const boundary of [
    '请把配对码当密码',
    '不是操作系统级沙箱',
    '前向保密（PFS）轮换',
    '帧内重放保护',
    '不防端点失陷',
    '当前没有团队账号',
    '移动端为开发构建',
    '未签名未公证',
  ]) {
    assert.ok(text.includes(boundary), `missing boundary disclosure: ${boundary}`);
  }
  assert.ok(
    html.includes('https://github.com/flygpt-cc/Nini/blob/main/docs/adr/0002-relay-security.md'),
  );
});

test('quick-start and CTAs link to /console, mock, install script and GitHub', () => {
  assert.match(html, /<section[^>]*id="start"/);
  assert.match(html, /<a class="btn primary" href="\/console">进入控制台<\/a>/);
  assert.match(html, /<a class="nav-cta" href="\/console">进入控制台<\/a>/);
  assert.match(html, /href="\/console\/\?mock=1"/);
  assert.match(html, /<a class="btn" href="\/install\.sh">一条命令安装<\/a>/);
  assert.ok(html.includes('href="https://github.com/flygpt-cc/Nini"'));
  assert.ok(html.includes('href="https://github.com/flygpt-cc/Nini/blob/main/LICENSE"'));
  assert.ok(
    html.includes(
      'href="https://github.com/flygpt-cc/Nini/blob/main/docs/protocol/contract-v1.md"',
    ),
  );
  assert.ok(text.includes('今晚就能试，不用先迁移'));
  assert.ok(text.includes('nini pair'));
  assert.ok(text.includes('nini import opencode --dry-run'));
  // e2e-console-base hooks: landing copy must not collide with the console shell.
  assert.ok(text.includes('进入控制台'));
  assert.ok(text.includes('Agent 留在你的机器上'));
  assert.ok(!html.includes('Nini 控制台'), 'must not contain the console shell marker');
});

test('main copy avoids engineering internals and test numbers (product language only)', () => {
  const banned = [
    [/\bdaemon\b/i, 'daemon'],
    [/\bpty\b/i, 'PTY'],
    [/\bseq\b/i, 'seq'],
    [/\bsqlite\b/i, 'sqlite'],
    [/\bpayload\b/i, 'payload'],
    [/\be2e\b/i, 'E2E'],
    [/1115\s*passed/i, '1115 passed'],
    [/108,994/, '108,994'],
    [/22 个 payload/i, '22 个 payload'],
  ];
  for (const [pattern, label] of banned) {
    assert.ok(!pattern.test(html), `engineering jargon leaked into landing page: ${label}`);
  }
  // No unverified superlatives / ranking words from POSITIONING §4.2 (copy only:
  // CSS legitimately uses `width: 100%`).
  for (const word of [
    '最好',
    '最强',
    '绝对安全',
    '零信任',
    '100%',
    '永远',
    '无缝',
    'lorem ipsum',
  ]) {
    assert.ok(!new RegExp(word, 'i').test(text), `banned marketing word: ${word}`);
  }
});

test('the only script is the deferred Cloudflare Web Analytics beacon', () => {
  // Analytics contract: one external, deferred beacon carrying the shared
  // nini.flygpt.cc site token — no inline scripts, no other CDN, no trackers.
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, 'landing page ships exactly one <script>');
  const [attrs, body] = scripts[0].slice(1);
  assert.equal(body.trim(), '', 'beacon must be an external script, no inline code');
  assert.match(attrs, /\bdefer\b/, 'beacon must not block rendering');
  assert.match(attrs, /\bsrc="https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js"/);
  assert.match(attrs, /\bdata-cf-beacon='\{"token": "a90a214e0bc64ffe84a59f7c7497dccf"\}'/);
  assert.ok(html.indexOf('<script') < html.indexOf('</head>'), 'beacon lives in <head>');
});

test('no external http(s) resource is loaded (hyperlinks and the beacon excepted)', () => {
  // Offline-first: no stylesheets and no remote images; the beacon test above
  // is the only exception for scripts.
  assert.ok(!/<iframe\b/i.test(html), 'landing page must not embed iframes');

  const styleBlocks = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  assert.ok(styleBlocks.length === 1, 'exactly one inline <style> block');
  const css = styleBlocks[0];
  assert.ok(!/@import\b/i.test(css), 'no CSS @import');
  for (const match of css.matchAll(/url\(\s*['"]?([^'")]+)/g)) {
    assert.ok(
      match[1].startsWith('/') || match[1].startsWith('data:'),
      `remote CSS url: ${match[1]}`,
    );
  }
  for (const match of css.matchAll(/https?:\/\//g)) {
    assert.fail(`external URL in inline CSS: ${match[0]}`);
  }

  // Resource-bearing attributes must be root-relative (or data:), never http(s).
  const resourceTags = html.match(/<(?:link|img|source|video|audio|embed|object)\b[^>]*>/gi) ?? [];
  assert.ok(resourceTags.length > 0, 'expected brand imagery');
  for (const tag of resourceTags) {
    for (const match of tag.matchAll(/(?:src|href)="([^"]+)"/gi)) {
      const value = match[1];
      assert.ok(
        value.startsWith('/') || value.startsWith('data:'),
        `resource must be same-origin: ${value}`,
      );
    }
  }
});

test('every referenced /brand/... file exists in apps/web/public', () => {
  const refs = new Set();
  for (const match of html.matchAll(/(?:src|href)="(\/brand\/[^"#?]+)(?:[?#][^"]*)?"/g)) {
    refs.add(match[1]);
  }
  assert.ok(refs.has('/brand/favicon-32.png'), 'favicon referenced');
  assert.ok(refs.has('/brand/mark-dark.svg'), 'brand mark referenced');
  for (const ref of refs) {
    const file = path.join(publicDir, ref.slice(1));
    assert.ok(existsSync(file), `missing brand asset referenced by home.html: ${ref}`);
  }
  // og:image maps to a real public asset too (strip the production origin).
  const ogImage = /property="og:image" content="https:\/\/nini\.flygpt\.cc(\/brand\/[^"]+)"/.exec(
    html,
  );
  assert.ok(ogImage, 'og:image must be an absolute production URL');
  assert.ok(existsSync(path.join(publicDir, ogImage[1].slice(1))), 'og:image asset missing');
});

test('page is root-static-usable: no relative asset paths, no fabricated ICP number', () => {
  for (const match of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const value = match[1];
    const ok =
      value.startsWith('#') ||
      value.startsWith('/') ||
      value.startsWith('https://github.com/flygpt-cc/Nini') ||
      value.startsWith('https://') ||
      value.startsWith('mailto:');
    assert.ok(ok, `unexpected relative/unsafe link: ${value}`);
    if (!value.startsWith('#')) {
      // Every non-https internal link must be root-absolute so it works at `/`.
      assert.ok(!value.startsWith('./') && !value.startsWith('../'), `relative link: ${value}`);
    }
  }
  // No invented ICP filing number: the placeholder carries no digits.
  assert.ok(!/ICP\s*备?\s*\d{4,}/i.test(html), 'must not invent an ICP filing number');
  assert.ok(html.includes('ICP 备案号待补充'));
  // Chinese-primary page with no lorem ipsum.
  const cjk = (html.match(/[\u4e00-\u9fff]/g) ?? []).length;
  assert.ok(cjk > 900, `expected Chinese-primary copy, found ${cjk} CJK chars`);
  assert.ok(!/lorem ipsum/i.test(html));
});
