#!/usr/bin/env node
/**
 * Marketing landing page — static checks on `apps/web/public/home.html`.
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
 * T1346 productized the page: user scenarios and benefits lead, engineering
 * internals (`daemon`, `PTY`, `seq`, `sqlite`, relay payloads, E2E/test numbers)
 * are out of the page copy.
 *
 * T1348 rewrote the information architecture as one product story instead of a
 * list of project milestones: Hero (one promise) → what Nini is (personal PC
 * base → three experiences → private assets) → three experience scenes
 * (conversation / creation / entertainment) → why it is different (the new
 * internet model) → a compact trust strip with folded boundaries → quick start.
 * The old fragmented `#scenes` / `#vision` / `#capabilities` / `#clients`
 * sections are gone; the five clients fold into the product definition as
 * honest status tags. The private-digital-asset positioning (code agent as the
 * technical base, build / game agents around a personal PC) is integrated into
 * the narrative instead of being a standalone vision section.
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
  .replace(/<script[\s\S]*?<\/script>/g, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ');

test('public/home.html exists and is a complete HTML document', () => {
  assert.ok(existsSync(homePath), 'apps/web/public/home.html must exist');
  assert.ok(html.length > 4000, 'landing page is a real page, not a stub');
  assert.match(html, /^<!doctype html>/i);
  // Multilingual pages carry `dir` next to lang (ar is rtl); zh-CN stays ltr.
  assert.match(html, /<html lang="zh-CN" dir="ltr">/);
  assert.match(html, /<meta charset="UTF-8" \/>/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1\.0" \/>/);
});

test('title, description and Open Graph / Twitter tags are complete', () => {
  assert.match(html, /<title>Nini — Agent 留在你的机器上，会话跟着你走<\/title>/);
  assert.match(html, /<meta\s+name="description"\s+content="[^"]{40,}"/);
  // The description speaks product language (private agent base on your PC),
  // not the old engineering whitepaper line or the old control-plane-only line.
  assert.ok(html.includes('私有智能体底座'), 'meta description names the product');
  assert.ok(!html.includes('coding agent 的随身控制面'));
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

test('hero leads with the one promise, the product definition, CTAs and the approval mockup', () => {
  assert.match(
    html,
    /<h1[^>]*id="hero-title"[^>]*>[\s\S]*Agent 留在你的机器上，[\s\S]*会话跟着你走。[\s\S]*<\/h1>/,
  );
  assert.ok(text.includes('Agent 留在你的机器上，'));
  assert.ok(text.includes('会话跟着你走。'));
  // One product definition: a private agent base on your personal PC.
  for (const phrase of [
    'Nini 把你的个人 PC 变成私有智能体底座',
    '随时对话、审批、接管',
    'build / game agent 在同一块底座上持续创作作品与内容',
    '所有对话与资产都归你所有',
    '不用守着电脑，也不用把代码搬到云端',
  ]) {
    assert.ok(text.includes(phrase), `missing hero definition copy: ${phrase}`);
  }
  // Hero CTAs: enter console, one-command install, mock demo.
  assert.match(html, /<a class="btn primary" href="\/console">进入控制台<\/a>/);
  assert.match(html, /<a class="btn" href="\/install\.sh">一条命令安装<\/a>/);
  assert.match(html, /<a class="btn ghost" href="\/console\/\?mock=1">先看 Mock 演示<\/a>/);
  // Trust chips (kept short).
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
});

test('navigation follows the product story and ends with the console CTA', () => {
  const nav = /<nav class="nav-links"[\s\S]*?<\/nav>/.exec(html);
  assert.ok(nav, 'main nav missing');
  const links = [...nav[0].matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links, [
    '#product',
    '#experiences',
    '#model',
    '#security',
    '#faq',
    '#start',
    '/console',
  ]);
  assert.match(html, /<a class="nav-cta" href="\/console">进入控制台<\/a>/);
});

test('product section explains Nini in one picture: base → experiences → private assets', () => {
  assert.match(html, /<section[^>]*id="product"/);
  assert.ok(text.includes('从一台个人 PC，长出你的私有化数字资产服务'), 'missing product headline');
  for (const phrase of [
    'Nini 是什么',
    '私有化数字资产服务',
    '娱乐、创作、智能体对话',
    'code agent 是技术底座',
    'build agent、game agent 等智能体围绕个人 PC',
    '无限生产力',
    '独家内容体验',
    '新的互联网模式',
    // three-step picture in user language, not a technical architecture diagram
    '个人 PC · 智能体底座',
    '对话 · 创作 · 娱乐',
    '你的私有数字资产',
    '归你所有',
    '可带走',
    '可离线',
  ]) {
    assert.ok(text.includes(phrase), `missing product copy: ${phrase}`);
  }
  // Five clients fold into the product definition as honest status tags.
  for (const client of ['命令行', '网页控制台', 'iPhone', 'Android', 'macOS 桌面']) {
    assert.ok(text.includes(client), `missing client tag: ${client}`);
  }
  for (const status of ['可用', '从源码可用', '开发构建 · 暂无商店包', '调试构建 · 未签名']) {
    assert.ok(text.includes(status), `missing honest status label: ${status}`);
  }
  assert.ok(text.includes('Windows 暂未支持'));
  // No old technical matrix table, and the clients no longer own a big section.
  assert.ok(!/<table\b/i.test(html), 'old five-end technical matrix table must be gone');
  assert.ok(!html.includes('id="clients"'), 'five clients must not be a standalone section');
});

test('three experience blocks: conversation, creation, entertainment', () => {
  assert.match(html, /<section[^>]*id="experiences"/);
  for (const phrase of [
    '同一块底座上，对话、创作、娱乐',
    // 01 conversation on the code-agent base
    '体验 01 · 智能体对话',
    '人走了，任务还在跑',
    '长任务在个人 PC 上继续跑',
    '网页、手机、桌面随时看进度、回消息、批权限',
    '断线回来，接着同一场会话说',
    '已可用',
    // 02 creation with the build agent (honestly marked as in progress)
    '体验 02 · 创作',
    '从一个想法，到能交付的作品',
    'Build Agent',
    '把想法做成可交付作品',
    '本地文件',
    '创作产线',
    '逐步构建中',
    // 03 entertainment with the game agent (honestly marked as in progress)
    '体验 03 · 娱乐',
    '自己的互动娱乐，自己拥有',
    'NGE 游戏运行时',
    '常山赵子龙·单骑救主',
    'Game Agent',
    '正在构建',
    '独家内容体验',
  ]) {
    assert.ok(text.includes(phrase), `missing experience copy: ${phrase}`);
  }
  // Three distinct experience articles.
  const expBlocks = [...html.matchAll(/<article class="exp(?:\s+flip)?">/g)];
  assert.equal(expBlocks.length, 3, 'expected three experience blocks');
});

test('why-it-is-different section states the new internet model with three short supports', () => {
  assert.match(html, /<section[^>]*id="model"/);
  for (const phrase of [
    '把个人 PC 从生产工具，变成你的私有化数字资产服务器',
    '你不只是在平台上消费内容',
    '个人既是消费者，也是创造者',
    '新的互联网模式',
    '资产在你手里',
    '无限生产力',
    '独家内容体验',
  ]) {
    assert.ok(text.includes(phrase), `missing model copy: ${phrase}`);
  }
  assert.equal(
    [...html.matchAll(/<article class="model-point">/g)].length,
    3,
    'expected exactly three short supports',
  );
  // Honest framing: a direction still being built, not a claim that the
  // game/build agent ecosystem already shipped.
  assert.ok(text.includes('这是一条正在构建的路线'));
  assert.ok(text.includes('会逐步长到同一套本机底座上'));
  assert.ok(text.includes('创作产线'));
});

test('security strip keeps four trust points and honest folded boundaries', () => {
  assert.match(html, /<section[^>]*id="security"/);
  for (const phrase of [
    '代码和密钥留在你手里，边界也写在明面上',
    '代码与密钥留在你的机器上',
    '默认不暴露端口',
    '中继只见密文',
    'MIT 开源，可自审、可自建',
    '端到端加密',
  ]) {
    assert.ok(text.includes(phrase), `missing security copy: ${phrase}`);
  }
  // Compact strip, not a wall of cards.
  assert.equal(
    [...html.matchAll(/<article class="trust-item">/g)].length,
    4,
    'expected a four-item trust strip',
  );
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

test('quick-start keeps steps, install commands and CTAs to console, mock, install and GitHub', () => {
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
  for (const command of [
    'curl -fsSL https://raw.githubusercontent.com/flygpt-cc/Nini/main/scripts/install-cli.sh | bash -s -- --from-git',
    'nini serve --detach --workspace ~/code/your-project',
    'nini status',
  ]) {
    assert.ok(text.includes(command), `missing install command: ${command}`);
  }
  // e2e-console-base hooks: landing copy must not collide with the console shell.
  assert.ok(text.includes('进入控制台'));
  assert.ok(text.includes('Agent 留在你的机器上'));
  assert.ok(!html.includes('Nini 控制台'), 'must not contain the console shell marker');
});

test('sections run as one story and the old fragmented sections are gone', () => {
  const order = ['hero', 'product', 'experiences', 'model', 'security', 'start', 'faq'];
  let cursor = -1;
  for (const id of order) {
    const at = html.indexOf(`id="${id}"`);
    assert.ok(at > cursor, `section #${id} must exist and follow the previous one`);
    cursor = at;
  }
  for (const id of ['scenes', 'vision', 'capabilities', 'clients']) {
    assert.ok(!html.includes(`id="${id}"`), `old fragmented section #${id} must be gone`);
  }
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

test('the only executable script is the deferred Cloudflare Web Analytics beacon', () => {
  // Analytics contract: one external, deferred beacon carrying the shared
  // nini.flygpt.cc site token — no inline scripts, no other CDN, no trackers.
  // `<script type="application/ld+json">` is a JSON data block (never executed);
  // it is asserted separately below.
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
    (m) => !/type="application\/ld\+json"/.test(m[1]),
  );
  assert.equal(scripts.length, 1, 'landing page ships exactly one executable <script>');
  const [attrs, body] = scripts[0].slice(1);
  assert.equal(body.trim(), '', 'beacon must be an external script, no inline code');
  assert.match(attrs, /\bdefer\b/, 'beacon must not block rendering');
  assert.match(attrs, /\bsrc="https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js"/);
  assert.match(attrs, /\bdata-cf-beacon='\{"token": "a90a214e0bc64ffe84a59f7c7497dccf"\}'/);
  assert.ok(html.indexOf('<script') < html.indexOf('</head>'), 'beacon lives in <head>');
});

test('JSON-LD describes only what the page visibly says (WebSite / SoftwareApplication / FAQPage)', () => {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)];
  assert.equal(blocks.length, 1, 'exactly one JSON-LD data block');
  const data = JSON.parse(blocks[0][1]);
  const graph = data['@graph'] ?? [];
  const types = graph.map((node) => node['@type']);
  assert.deepEqual(types, ['WebSite', 'SoftwareApplication', 'FAQPage']);
  const site = graph.find((node) => node['@type'] === 'WebSite');
  assert.equal(site.url, 'https://nini.flygpt.cc/');
  const app = graph.find((node) => node['@type'] === 'SoftwareApplication');
  assert.equal(app.license, 'https://github.com/flygpt-cc/Nini/blob/main/LICENSE');
  // Structured-data FAQ must match the visible FAQ: same count, same questions.
  // (Marking up questions the page does not show is a search-engine violation.)
  const faqNode = graph.find((node) => node['@type'] === 'FAQPage');
  const visible = [...html.matchAll(/<details class="faq-item">\s*<summary>([\s\S]*?)<\/summary>/g)].map(
    (m) => m[1].replace(/<[^>]+>/g, '').trim(),
  );
  const marked = faqNode.mainEntity.map((q) => q.name);
  assert.ok(visible.length >= 5, 'visible FAQ rendered');
  assert.deepEqual(marked, visible, 'FAQPage questions must equal the visible FAQ');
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
  // `<link rel="canonical">` / `rel="alternate"` carry absolute URLs by spec and
  // load nothing — asserted explicitly instead of whitelisted silently.
  const resourceTags = html.match(/<(?:link|img|source|video|audio|embed|object)\b[^>]*>/gi) ?? [];
  assert.ok(resourceTags.length > 0, 'expected brand imagery');
  for (const tag of resourceTags) {
    if (/rel="(?:canonical|alternate)"/.test(tag)) continue;
    for (const match of tag.matchAll(/(?:src|href)="([^"]+)"/gi)) {
      const value = match[1];
      assert.ok(
        value.startsWith('/') || value.startsWith('data:'),
        `resource must be same-origin: ${value}`,
      );
    }
  }
  const canonicals = [...html.matchAll(/<link\b[^>]*rel="canonical"[^>]*>/gi)];
  assert.equal(canonicals.length, 1, 'exactly one canonical link');
  assert.match(canonicals[0][0], /href="https:\/\/nini\.flygpt\.cc\/"/);
  // hreflang alternates (16 locales + x-default) are SEO links, not resources.
  const alternates = [...html.matchAll(/<link\b[^>]*rel="alternate"[^>]*>/gi)].map((m) => m[0]);
  const hreflangLinks = alternates.filter((tag) => /\bhreflang="/.test(tag));
  assert.equal(hreflangLinks.length, 17, '16 locale hreflang links + x-default');
  for (const tag of hreflangLinks) {
    assert.match(tag, /href="https:\/\/nini\.flygpt\.cc\/(?:[a-z-]+\/)?"/, `hreflang href: ${tag}`);
  }
  const textAlternates = alternates.filter((tag) => /type="text\/plain"/.test(tag));
  assert.equal(textAlternates.length, 1, 'exactly one llms.txt alternate link');
  assert.match(textAlternates[0], /href="\/llms\.txt"/);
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
