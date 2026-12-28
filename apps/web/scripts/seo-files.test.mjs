#!/usr/bin/env node
/**
 * Crawler / AI-assistant surface — static checks on the root-static SEO files
 * and the multilingual GEO layer served next to the landing pages:
 *
 *   apps/web/public/robots.txt          crawl policy + sitemap pointer
 *   apps/web/public/sitemap.xml         multilingual sitemap (16 URLs, hreflang alternates)
 *   apps/web/public/llms.txt            zh-CN / English llmstxt.org-style brief + language index
 *   apps/web/public/<locale>/llms.txt   15 per-locale briefs generated from each catalog
 *
 *   node apps/web/scripts/seo-files.test.mjs
 *
 * Served by the production Caddyfile through the tail fallback
 * (`try_files {path} /home.html`) — a real file wins, so these are reachable
 * at https://nini.flygpt.cc/{robots.txt,sitemap.xml,llms.txt} and
 * https://nini.flygpt.cc/<locale>/llms.txt with no extra route. What has to hold:
 *
 *   - robots.txt: parseable groups, `Allow: /`, `/console` and `/s/` closed
 *     (the console is an empty SPA shell; share pages already send
 *     `X-Robots-Tag: noindex, nofollow`), sitemap pointer is absolute https;
 *   - sitemap.xml: well-formed multilingual urlset — one <url> per locale from
 *     `locales.json` (zh root first), each listing all 16 hreflang alternates +
 *     x-default → root, no console / share / no-slash / www variants;
 *   - root llms.txt: markdown H1 + blockquote summary first (llmstxt.org spec),
 *     carries the current positioning sentence, the "不是" boundaries, the
 *     security boundaries, a complete 16-language index and never the banned
 *     hype words;
 *   - per-locale llms.txt (15 non-zh): generated from that locale's catalog
 *     (H1, blockquote, FAQ 6 Q/A, 7 security bounds + foot, absolute links), no
 *     unresolved `{code}` / `{link}` placeholders or undefined/null — asserted
 *     against the catalog values, so a translation swap only needs a re-run of
 *     `build-landing-i18n.mjs`;
 *   - the generator's `--check` covers sitemap + per-locale llms;
 *   - every locale page's JSON-LD is localized (url / inLanguage / description
 *     / FAQPage) and matches the visible FAQ and catalog;
 *   - the files never leak credentials or internal hostnames.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  catalogMarkdown,
  checkAll,
  loadSources,
  renderAll,
  renderGeoAll,
} from './build-landing-i18n.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');
const SITE = 'https://nini.flygpt.cc';
const SECURITY_DOC_URL =
  'https://github.com/flygpt-cc/Nini/blob/main/docs/adr/0002-relay-security.md';

const read = (name) => {
  const file = path.join(publicDir, name);
  assert.ok(existsSync(file), `apps/web/public/${name} must exist`);
  return readFileSync(file, 'utf8');
};
const robots = read('robots.txt');
const sitemap = read('sitemap.xml');
const llms = read('llms.txt');
const home = read('home.html');

const { registry, catalogs } = loadSources();
const { locales } = registry;
const nonZh = locales.filter((locale) => locale.path !== '/');

const pageFile = (locale) =>
  locale.path === '/'
    ? path.join(publicDir, 'home.html')
    : path.join(publicDir, locale.path.slice(1, -1), 'index.html');

const localeLlms = new Map(
  nonZh.map((locale) => {
    const name = `${locale.path.slice(1, -1)}/llms.txt`;
    assert.ok(existsSync(path.join(publicDir, name)), `apps/web/public/${name} must exist`);
    return [locale.code, readFileSync(path.join(publicDir, name), 'utf8')];
  }),
);

/** Minimal XML well-formedness check for the tag subset sitemap.xml uses. */
function assertBalancedXml(source) {
  const xml = source.replace(/^<\?xml[^>]*\?>\s*/, '');
  const stack = [];
  const tagRe = /<(\/?)([A-Za-z:][\w:.-]*)((?:"[^"]*"|[^>"])*?)(\/?)>/g;
  let match;
  let lastIndex = 0;
  while ((match = tagRe.exec(xml))) {
    const between = xml.slice(lastIndex, match.index);
    assert.ok(
      !/[<>]/.test(between),
      `stray angle bracket before <${match[2]}>: ${between.trim().slice(0, 40)}`,
    );
    lastIndex = tagRe.lastIndex;
    const [, closing, name, attrs, selfClosing] = match;
    if (closing) {
      assert.equal(stack.pop(), name, `closing </${name}> matches the open tag`);
    } else if (selfClosing) {
      // void element
    } else {
      assert.ok(!attrs.includes('<'), `unquoted < in <${name}>`);
      stack.push(name);
    }
  }
  assert.equal(xml.slice(lastIndex).trim(), '', 'no trailing markup after the root element');
  assert.deepEqual(stack, [], 'every element is closed');
}

test('robots.txt: standard groups, open landing page, closed console and share paths', () => {
  const groups = [];
  let current = null;
  for (const rawLine of robots.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [field, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    const key = field.trim().toLowerCase();
    if (key === 'user-agent') {
      current = { agent: value, rules: [] };
      groups.push(current);
    } else if (key === 'allow' || key === 'disallow') {
      assert.ok(current, `robots rule before any User-agent: ${line}`);
      current.rules.push([key, value]);
    } else if (key === 'sitemap') {
      assert.match(value, /^https:\/\/nini\.flygpt\.cc\/sitemap\.xml$/, 'sitemap pointer');
    } else {
      assert.fail(`unexpected robots.txt directive: ${line}`);
    }
  }
  assert.ok(groups.length > 1, 'wildcard group + named AI crawler groups');
  assert.equal(groups[0].agent, '*', 'wildcard group comes first');
  for (const group of groups) {
    assert.ok(
      group.rules.some(([k, v]) => k === 'allow' && v === '/'),
      `${group.agent}: landing page open`,
    );
    for (const closed of ['/console', '/s/']) {
      assert.ok(
        group.rules.some(([k, v]) => k === 'disallow' && v === closed),
        `${group.agent}: ${closed} closed`,
      );
    }
    // No rule may re-open the console or share pages.
    for (const [key, value] of group.rules) {
      if (key !== 'allow') continue;
      assert.ok(
        !value.startsWith('/console') && !value.startsWith('/s/'),
        `${group.agent}: Allow ${value} re-opens a closed path`,
      );
    }
    // llms.txt (root and per-locale) stays explicitly crawlable.
    assert.ok(
      group.rules.some(([k, v]) => k === 'allow' && v === '/llms.txt'),
      `${group.agent}: llms.txt explicitly open`,
    );
  }
  const named = groups.slice(1).map((g) => g.agent);
  for (const bot of ['GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended']) {
    assert.ok(named.includes(bot), `named group for ${bot}`);
  }
  // Header comment documents the multilingual surface.
  assert.match(robots, /多语言页面/);
  assert.match(robots, /<locale>\/llms\.txt/);
});

test('robots.txt does not block the assets or the llms.txt brief', () => {
  for (const open of ['/brand/', '/llms.txt', '/sitemap.xml']) {
    assert.ok(
      !new RegExp(`^Disallow:\\s*${open.replace(/[/.]/g, '\\$&')}`, 'm').test(robots),
      `${open} must stay crawlable`,
    );
  }
});

test('sitemap.xml: multilingual urlset — 16 canonical URLs, each with 16 hreflang + x-default', () => {
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
  assert.match(
    sitemap,
    /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9" xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml">/,
  );
  assertBalancedXml(sitemap);
  assert.match(sitemap, /<\/urlset>\s*$/);

  const blocks = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => m[1]);
  assert.equal(blocks.length, 16, 'one <url> per locale');
  assert.equal((sitemap.match(/<url>/g) ?? []).length, 16, '<url> / block counts match');
  assert.equal((sitemap.match(/<\/url>/g) ?? []).length, 16, '</url> counts match');

  const expectedLocs = locales.map((locale) => `${SITE}${locale.path}`);
  const locs = [];
  const lastmods = new Set();
  for (const [i, block] of blocks.entries()) {
    const loc = /<loc>([^<]+)<\/loc>/.exec(block)[1];
    locs.push(loc);
    assert.equal(loc, expectedLocs[i], `block ${i}: <loc> follows locales.json order`);
    const lastmod = /<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/.exec(block)[1];
    lastmods.add(lastmod);
    assert.ok(
      !Number.isNaN(Date.parse(`${lastmod}T00:00:00Z`)),
      `block ${i}: lastmod is a real date`,
    );
    assert.match(block, /<changefreq>weekly<\/changefreq>/, `block ${i}: changefreq`);
    assert.match(
      block,
      new RegExp(`<priority>${i === 0 ? '1\\.0' : '0\\.8'}</priority>`),
      `block ${i}: priority (root 1.0, others 0.8)`,
    );

    const links = [
      ...block.matchAll(/<xhtml:link rel="alternate" hreflang="([^"]+)" href="([^"]+)"\/>/g),
    ];
    assert.equal(links.length, 17, `block ${i}: 16 locales + x-default`);
    const byTag = new Map(links.map(([, code, href]) => [code, href]));
    assert.equal(byTag.size, 17, `block ${i}: no duplicate hreflang`);
    assert.deepEqual(
      [...byTag.keys()].sort(),
      [...locales.map((locale) => locale.code), 'x-default'].sort(),
      `block ${i}: hreflang set equals 16 locales + x-default`,
    );
    for (const target of locales) {
      assert.equal(
        byTag.get(target.code),
        `${SITE}${target.path}`,
        `block ${i}: hreflang ${target.code}`,
      );
    }
    assert.equal(byTag.get('x-default'), `${SITE}/`, `block ${i}: x-default → zh root`);
    assert.equal(byTag.get('zh-CN'), `${SITE}/`, `block ${i}: zh-CN → root`);
  }
  assert.deepEqual(locs, expectedLocs, '<loc> list equals the 16 locale URLs');
  assert.equal(lastmods.size, 1, 'one consistent <lastmod> across the file');

  // Canonical-only shapes: root "/" first, then "/<lowercase-segment>/"; no
  // no-slash variants, no console / share pages, only the canonical host.
  assert.equal(locs[0], `${SITE}/`);
  for (const loc of locs) {
    assert.match(
      loc,
      /^https:\/\/nini\.flygpt\.cc\/(?:[a-z]+(?:-[a-z]+)?\/)?$/,
      `canonical loc: ${loc}`,
    );
    assert.ok(!loc.endsWith('index.html'), `no explicit index.html: ${loc}`);
    assert.ok(!loc.endsWith('home.html'), `no /home.html: ${loc}`);
  }
  assert.equal(
    locs[locales.findIndex((locale) => locale.code === 'pt-BR')],
    `${SITE}/pt-br/`,
    'pt-BR URL keeps the lower-case /pt-br/ path',
  );
  assert.ok(
    sitemap.includes('hreflang="pt-BR" href="https://nini.flygpt.cc/pt-br/"'),
    'pt-BR hreflang maps to /pt-br/',
  );
  assert.ok(!/hreflang="pt-br"/.test(sitemap), 'pt-br lowercase tag is wrong');
  assert.ok(!/www\.flygpt\.cc/.test(sitemap), 'canonical host is nini.flygpt.cc');
  assert.ok(!/console|\/s\/|home\.html/.test(sitemap), 'no console/share/home variants');
  assert.ok(!/undefined|null/.test(sitemap), 'no undefined/null in sitemap');
});

test('llms.txt follows the llmstxt.org shape: H1, blockquote summary, H2 sections, links', () => {
  const lines = llms.split('\n');
  assert.equal(lines[0], '# Nini', 'first line is the H1 product name');
  const firstBlockquote = lines.findIndex((l) => l.startsWith('>'));
  assert.ok(firstBlockquote > 0 && firstBlockquote < 6, 'blockquote summary right after the H1');
  const summaryBlock = [];
  for (let i = firstBlockquote; i < lines.length && lines[i].startsWith('>'); i += 1) {
    summaryBlock.push(lines[i]);
  }
  const summary = summaryBlock.join('\n');
  assert.ok(
    summary.includes('Agent 留在你的机器上，会话跟着你走。'),
    'Chinese positioning sentence',
  );
  assert.ok(
    summary.includes('Your agent stays on your machine. The session goes with you.'),
    'English positioning sentence',
  );
  const h2 = lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
  assert.ok(
    h2.length >= 6,
    'sections: what it is not, pillars, clients, quick start, security, docs',
  );
  for (const expected of ['不是什么', '快速开始', '安全口径与边界', '文档']) {
    assert.ok(
      h2.some((title) => title.includes(expected)),
      `missing section: ${expected}`,
    );
  }
  assert.ok(/^## Optional$/m.test(llms), 'Optional section as llmstxt.org defines it');
  // Links are absolute https so an assistant can fetch them directly.
  const links = [...llms.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 10, 'doc links present');
  for (const link of links) {
    assert.match(link, /^https:\/\//, `llms.txt link must be absolute https: ${link}`);
  }
});

test('llms.txt indexes all 16 languages: native name, page URL and llms.txt URL', () => {
  assert.match(llms, /^## Languages \/ 多语言$/m, 'language index section');
  const section = llms.split(/^## Languages \/ 多语言$/m)[1].split(/^## /m)[0];
  const rows = section
    .split('\n')
    .filter(
      (line) => line.startsWith('| ') && !line.startsWith('| 语言') && !/^\|\s*-+/.test(line),
    );
  assert.equal(rows.length, 16, '16 language rows');
  for (const locale of locales) {
    const pageUrl = `${SITE}${locale.path}`;
    const llmsUrl = locale.path === '/' ? `${SITE}/llms.txt` : `${SITE}${locale.path}llms.txt`;
    assert.ok(section.includes(pageUrl), `page URL for ${locale.code}`);
    assert.ok(section.includes(llmsUrl), `llms.txt URL for ${locale.code}`);
    const row = rows.find((line) => line.includes(`(${locale.code})`));
    assert.ok(row, `row for ${locale.code}`);
    assert.ok(row.includes(locale.name), `native name ${locale.name} in ${locale.code} row`);
    assert.ok(row.includes(pageUrl) && row.includes(llmsUrl), `${locale.code} row URLs`);
  }
  // Only https absolute URLs in the index, no console/share paths.
  for (const url of section.match(/https?:\/\/[^\s|)。，]+/g) ?? []) {
    assert.match(
      url,
      /^https:\/\/nini\.flygpt\.cc\/(?:[a-z]+(?:-[a-z]+)?\/)?(?:llms\.txt|sitemap\.xml)?$/,
      `index URL: ${url}`,
    );
  }
  assert.ok(!/console|\/s\//.test(section), 'language index must not link console/share');
});

test('llms.txt states the boundaries and never the banned hype words', () => {
  for (const phrase of [
    '远程控制面',
    '不提供模型',
    '不托管执行',
    '没有 PFS 轮换',
    '**不是**操作系统级沙箱',
    '零信任',
    '绝对安全',
  ]) {
    assert.ok(llms.includes(phrase), `llms.txt must state: ${phrase}`);
  }
  // `零信任` / `绝对安全` may only appear inside a "do not write this" sentence.
  for (const line of llms.split('\n')) {
    if (!/零信任|绝对安全/.test(line)) continue;
    assert.ok(/不要写/.test(line), `banned word outside a negation: ${line.trim()}`);
  }
  for (const word of [
    '最好',
    '最强',
    '无缝',
    '革命',
    '颠覆',
    'game-changer',
    'seamless',
    'best-in-class',
  ]) {
    assert.ok(!new RegExp(word, 'i').test(llms), `banned marketing word in llms.txt: ${word}`);
  }
});

test('llms.txt and the landing page agree on the one-line pitch', () => {
  // The pitch is the single source in docs/brand/POSITIONING-v2.md; both files
  // repeat it verbatim — a divergence means one of them was edited alone.
  const pitchZh = 'Agent 留在你的机器上，会话跟着你走。';
  assert.ok(llms.includes(pitchZh), 'llms.txt pitch');
  // The hero splits the pitch across two lines/spans, so compare whitespace-free.
  const squash = (s) => s.replace(/\s+/g, '');
  assert.ok(squash(home.replace(/<[^>]+>/g, '')).includes(squash(pitchZh)), 'home.html pitch');
});

test('per-locale llms.txt (15 non-zh): llmstxt shape + catalog FAQ, bounds and absolute links', () => {
  assert.equal(localeLlms.size, 15, '15 per-locale briefs; zh-CN is the root llms.txt');
  for (const locale of nonZh) {
    const text = localeLlms.get(locale.code);
    const catalog = catalogs.get(locale.code);
    const lines = text.split('\n');

    assert.equal(lines[0], '# Nini', `${locale.code}: H1 product name first`);
    assert.ok(text.startsWith('# Nini\n\n> '), `${locale.code}: blockquote summary follows the H1`);
    const firstBlockquote = lines.findIndex((line) => line.startsWith('>'));
    assert.ok(firstBlockquote > 0 && firstBlockquote < 6, `${locale.code}: blockquote position`);
    assert.ok(
      text.includes(catalogMarkdown(catalog.meta.description)),
      `${locale.code}: blockquote carries the locale meta.description`,
    );
    assert.ok(
      text.includes(catalogMarkdown(catalog.jsonLd.appDescription)),
      `${locale.code}: body carries the locale jsonLd.appDescription`,
    );

    // FAQ: localized section heading + all 6 catalog Q/A.
    assert.ok(lines.includes(`## ${catalog.nav.faq}`), `${locale.code}: FAQ heading uses nav.faq`);
    assert.equal(catalog.faq.items.length, 6, `${locale.code}: 6 FAQ items in the catalog`);
    for (const item of catalog.faq.items) {
      assert.ok(
        lines.includes(`### ${catalogMarkdown(item.question)}`),
        `${locale.code}: FAQ question present: ${item.question}`,
      );
      assert.ok(
        text.includes(catalogMarkdown(item.answer)),
        `${locale.code}: FAQ answer present: ${item.question}`,
      );
    }

    // Security: localized heading + bounds summary + 7 bounds + foot with link.
    assert.ok(
      lines.includes(`## ${catalog.nav.security}`),
      `${locale.code}: security heading uses nav.security`,
    );
    assert.ok(
      text.includes(catalogMarkdown(catalog.security.boundsSummary)),
      `${locale.code}: bounds summary`,
    );
    assert.equal(catalog.security.bounds.length, 7, `${locale.code}: 7 security bounds`);
    for (const bound of catalog.security.bounds) {
      assert.ok(
        lines.includes(`- ${catalogMarkdown(bound)}`),
        `${locale.code}: security bound present: ${bound.slice(0, 32)}`,
      );
    }
    const footPrefix = catalogMarkdown(catalog.security.foot).split('{link}')[0];
    assert.ok(text.includes(footPrefix), `${locale.code}: security foot text`);
    assert.ok(text.includes(SECURITY_DOC_URL), `${locale.code}: security foot link URL`);
    assert.ok(/^## Optional$/m.test(text), `${locale.code}: Optional section`);

    // Absolute https links for page, llms.txt, GitHub and license.
    const siteUrl = `${SITE}${locale.path}`;
    const llmsUrl = `${SITE}${locale.path}llms.txt`;
    assert.ok(
      lines.includes(`- ${locale.name}: ${siteUrl}`),
      `${locale.code}: canonical page URL row`,
    );
    assert.ok(lines.includes(`- llms.txt: ${llmsUrl}`), `${locale.code}: llms.txt URL row`);
    assert.ok(text.includes('https://github.com/flygpt-cc/Nini'), `${locale.code}: GitHub URL`);
    assert.ok(
      text.includes('https://github.com/flygpt-cc/Nini/blob/main/LICENSE'),
      `${locale.code}: license URL`,
    );
    for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
      assert.match(match[1], /^https:\/\//, `${locale.code}: markdown link must be absolute https`);
    }

    // Nothing unresolved: no `{code}` / `{link}` / unknown placeholder, no
    // undefined/null, no HTML markup leaked from the template.
    assert.ok(!/[{}]/.test(text), `${locale.code}: no unresolved placeholder`);
    assert.ok(!/\b(?:undefined|null)\b/.test(text), `${locale.code}: no undefined/null`);
    assert.ok(!/<[a-z]/i.test(text), `${locale.code}: markdown only, no HTML tags`);
  }
});

test('generator --check covers sitemap + per-locale llms (in sync, drift is reported)', () => {
  const sources = loadSources();
  const geo = renderGeoAll(sources);
  assert.equal(geo.size, 16, '16 generated GEO files: sitemap.xml + 15 locale llms.txt');
  assert.deepEqual(
    [...geo.keys()].map((file) => path.relative(publicDir, file)).sort(),
    ['sitemap.xml', ...nonZh.map((locale) => `${locale.path.slice(1, -1)}/llms.txt`)].sort(),
  );
  assert.deepEqual(
    checkAll(renderAll(sources), geo),
    [],
    'run: node apps/web/scripts/build-landing-i18n.mjs',
  );
  // Root llms.txt and per-locale pages are not part of the GEO write set.
  assert.ok(!geo.has(path.join(publicDir, 'llms.txt')), 'root llms.txt stays hand-written');
  // A drifted generated file must be reported by checkAll.
  const drifted = new Map(geo);
  const enLlms = [...geo.keys()].find((file) => file.endsWith('/en/llms.txt'));
  drifted.set(enLlms, `${geo.get(enLlms)}\n<!-- drift -->\n`);
  assert.deepEqual(checkAll(renderAll(sources), drifted), [enLlms], 'drift reported');
});

test('every locale page JSON-LD is localized: url / inLanguage / description / FAQPage', () => {
  for (const locale of locales) {
    const html = readFileSync(pageFile(locale), 'utf8');
    const match = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(match, `${locale.code}: JSON-LD block`);
    const graph = JSON.parse(match[1])['@graph'];
    const byType = Object.fromEntries(graph.map((node) => [node['@type'], node]));
    const catalog = catalogs.get(locale.code);
    const pageUrl = `${SITE}${locale.path}`;

    assert.equal(byType.WebSite.url, pageUrl, `${locale.code}: WebSite.url`);
    assert.deepEqual(byType.WebSite.inLanguage, catalog.jsonLd.inLanguage);
    assert.equal(
      byType.WebSite.inLanguage[0],
      locale.code,
      `${locale.code}: primary inLanguage is the locale`,
    );
    assert.equal(
      byType.WebSite.description,
      catalog.jsonLd.websiteDescription,
      `${locale.code}: WebSite.description from catalog`,
    );
    assert.equal(
      byType.SoftwareApplication.url,
      pageUrl,
      `${locale.code}: SoftwareApplication.url`,
    );
    assert.equal(
      byType.SoftwareApplication.description,
      catalog.jsonLd.appDescription,
      `${locale.code}: SoftwareApplication.description from catalog`,
    );

    const catalogItems = catalog.faq.items;
    assert.deepEqual(
      byType.FAQPage.mainEntity.map((q) => q.name),
      catalogItems.map((item) => item.question),
      `${locale.code}: FAQPage questions equal the catalog`,
    );
    assert.deepEqual(
      byType.FAQPage.mainEntity.map((q) => q.acceptedAnswer.text),
      catalogItems.map((item) => item.answer),
      `${locale.code}: FAQPage answers equal the catalog`,
    );
    const visible = [
      ...html.matchAll(/<details class="faq-item">\s*<summary>([\s\S]*?)<\/summary>/g),
    ].map((m) => m[1].replace(/<[^>]+>/g, '').trim());
    assert.deepEqual(
      byType.FAQPage.mainEntity.map((q) => q.name),
      visible,
      `${locale.code}: FAQPage equals the visible FAQ`,
    );
  }
});

test('none of the SEO / GEO files leak credentials or internal hostnames', () => {
  const haystack = [robots, sitemap, llms, ...localeLlms.values()].join('\n');
  for (const pattern of [
    /sk-[A-Za-z0-9]{16,}/,
    /token["'=: ]+[A-Za-z0-9_-]{20,}/i,
    /\.internal\b/,
    /tos-cn-beijing/i,
  ]) {
    assert.ok(!pattern.test(haystack), `leak pattern in SEO files: ${pattern}`);
  }
});
