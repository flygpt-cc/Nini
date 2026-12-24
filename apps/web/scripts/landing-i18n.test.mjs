#!/usr/bin/env node
/**
 * Multilingual landing pages — static checks for the generated locale pages
 * (`apps/web/public/home.html` for zh-CN plus `apps/web/public/<locale>/index.html`
 * for the other 15 locales).
 *
 *   node apps/web/scripts/landing-i18n.test.mjs
 *
 * What has to hold for every one of the 16 pages:
 *   - `<html lang="<bcp47>" dir="ltr|rtl">` (ar is `ar` + rtl);
 *   - self-referencing canonical (`https://nini.flygpt.cc/` for zh-CN, the
 *     locale path otherwise), matching `og:url`, `og:locale` and the other 15
 *     `og:locale:alternate` entries;
 *   - 16 `<link rel="alternate" hreflang>` (pt-BR keeps the `pt-BR` tag) plus
 *     `x-default` → zh root, and the llms.txt alternate (`/llms.txt` for zh,
 *     `/<locale>/llms.txt` for the rest — per-locale briefs are added by the
 *     GEO task);
 *   - the language switcher lives in the nav (outside `<nav class="nav-links">`
 *     so the landing-page nav assertions stay untouched), lists all 16 native
 *     names, links to every locale path and marks only the current locale with
 *     `aria-current="page"`;
 *   - still offline self-contained: one inline <style>, the only executable
 *     script is the deferred Cloudflare beacon, no external resources;
 *   - JSON-LD parses, keeps WebSite / SoftwareApplication / FAQPage and its
 *     FAQ questions/answers match both the visible FAQ and that locale's
 *     catalog (`faq.items`);
 *   - the generated HTML is exactly what the generator renders from the
 *     catalogs (`build-landing-i18n.mjs --check` equivalent);
 *   - the validator rejects a catalog with a missing key, an empty string, a
 *     wrong array length or unbalanced `{code}` markup.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkAll,
  I18N_DIR,
  loadSources,
  PUBLIC_DIR,
  renderAll,
  validateCatalog,
} from './build-landing-i18n.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
assert.equal(path.resolve(PUBLIC_DIR), path.join(webDir, 'public'), 'PUBLIC_DIR sanity');

const SOURCE = 'https://nini.flygpt.cc';

const { registry, reference, catalogs } = loadSources();
const { locales } = registry;
assert.equal(locales.length, 16, 'registry lists 16 locales');

const pageFile = (locale) =>
  locale.path === '/'
    ? path.join(PUBLIC_DIR, 'home.html')
    : path.join(PUBLIC_DIR, locale.path.slice(1, -1), 'index.html');

const pages = new Map(
  locales.map((locale) => {
    const file = pageFile(locale);
    assert.ok(existsSync(file), `missing generated page: ${path.relative(webDir, file)}`);
    return [locale.code, { locale, file, html: readFileSync(file, 'utf8') }];
  }),
);

const stripTags = (html) =>
  html
    .replace(/<style>[\s\S]*?<\/style>/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

const metaContent = (html, attr, key) => {
  const re = new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`, 'g');
  return [...html.matchAll(re)].map((m) => m[1]);
};

test('all 16 locale pages exist at their static paths (zh at /home.html, others at /<locale>/index.html)', () => {
  assert.equal(pages.size, 16);
  assert.ok(existsSync(path.join(PUBLIC_DIR, 'home.html')), 'zh-CN page is public/home.html');
  const expected = {
    'zh-CN': 'home.html',
    en: 'en/index.html',
    fr: 'fr/index.html',
    de: 'de/index.html',
    ru: 'ru/index.html',
    hi: 'hi/index.html',
    th: 'th/index.html',
    vi: 'vi/index.html',
    ms: 'ms/index.html',
    ar: 'ar/index.html',
    es: 'es/index.html',
    'pt-BR': 'pt-br/index.html',
    ja: 'ja/index.html',
    ko: 'ko/index.html',
    id: 'id/index.html',
    tr: 'tr/index.html',
  };
  for (const locale of locales) {
    const rel = path.relative(PUBLIC_DIR, pageFile(locale));
    assert.equal(rel, expected[locale.code], `${locale.code} path`);
  }
  // Locale path uniqueness and shape: "/" for zh, "/<segment>/" for the rest.
  for (const locale of locales) {
    if (locale.code === 'zh-CN') assert.equal(locale.path, '/');
    else assert.match(locale.path, /^\/[a-z]+(?:-[a-z]+)?\/$/);
  }
  assert.equal(pages.get('pt-BR').locale.path, '/pt-br/');
});

test('every page declares its lang + dir, self-canonical, og:url / og:locale and 15 alternates', () => {
  for (const { locale, html } of pages.values()) {
    assert.match(
      html,
      new RegExp(`^<!doctype html>\\n<html lang="${locale.code}" dir="${locale.dir}">`),
      `${locale.code}: lang/dir`,
    );
    assert.equal(locale.dir, locale.code === 'ar' ? 'rtl' : 'ltr', `${locale.code}: direction`);

    const canonicalUrl = `${SOURCE}${locale.path}`;
    const canonicals = [...html.matchAll(/<link\b[^>]*rel="canonical"[^>]*>/gi)].map((m) => m[0]);
    assert.equal(canonicals.length, 1, `${locale.code}: exactly one canonical`);
    assert.ok(
      canonicals[0].includes(`href="${canonicalUrl}"`),
      `${locale.code}: canonical points at itself (${canonicalUrl})`,
    );

    assert.deepEqual(
      metaContent(html, 'property', 'og:url'),
      [canonicalUrl],
      `${locale.code}: og:url`,
    );
    assert.deepEqual(
      metaContent(html, 'property', 'og:locale'),
      [locale.ogLocale],
      `${locale.code}: og:locale`,
    );
    const alternates = metaContent(html, 'property', 'og:locale:alternate');
    assert.equal(alternates.length, 15, `${locale.code}: 15 og:locale:alternate`);
    assert.ok(!alternates.includes(locale.ogLocale), `${locale.code}: alternate must exclude self`);
    for (const other of locales) {
      if (other.code === locale.code) continue;
      assert.ok(
        alternates.includes(other.ogLocale),
        `${locale.code}: missing alternate ${other.ogLocale}`,
      );
    }

    assert.deepEqual(
      metaContent(html, 'property', 'og:image'),
      [`${SOURCE}/brand/og-image-1200x630.png`],
      `${locale.code}: og:image`,
    );
    assert.deepEqual(metaContent(html, 'name', 'twitter:card'), ['summary_large_image']);
    assert.equal(
      metaContent(html, 'name', 'description')[0].length > 40,
      true,
      `${locale.code}: description`,
    );
  }
});

test('every page carries 16 hreflang alternates + x-default to the zh root, and the llms.txt alternate', () => {
  for (const { locale, html } of pages.values()) {
    const hreflangLinks = [
      ...html.matchAll(/<link\b[^>]*rel="alternate"[^>]*hreflang="[^"]+"[^>]*>/gi),
    ].map((m) => m[0]);
    assert.equal(hreflangLinks.length, 17, `${locale.code}: 16 locales + x-default`);
    const byTag = new Map();
    for (const tag of hreflangLinks) {
      const tagCode = /hreflang="([^"]+)"/.exec(tag)[1];
      const href = /href="([^"]+)"/.exec(tag)[1];
      assert.ok(!byTag.has(tagCode), `${locale.code}: duplicate hreflang ${tagCode}`);
      byTag.set(tagCode, href);
    }
    for (const target of locales) {
      assert.equal(
        byTag.get(target.code),
        `${SOURCE}${target.path}`,
        `${locale.code}: hreflang ${target.code}`,
      );
    }
    assert.equal(
      byTag.get('x-default'),
      `${SOURCE}/`,
      `${locale.code}: x-default points at zh root`,
    );
    assert.ok(byTag.has('pt-BR'), `${locale.code}: pt-BR hreflang must use the pt-BR tag`);
    assert.ok(!byTag.has('pt-br'), `${locale.code}: pt-br lowercase tag is wrong`);

    const llms = [
      ...html.matchAll(/<link\b[^>]*rel="alternate"[^>]*type="text\/plain"[^>]*>/gi),
    ].map((m) => m[0]);
    assert.equal(llms.length, 1, `${locale.code}: one llms.txt alternate`);
    const expectedLlms = locale.path === '/' ? '/llms.txt' : `${locale.path}llms.txt`;
    assert.ok(
      llms[0].includes(`href="${expectedLlms}"`),
      `${locale.code}: llms href ${expectedLlms}`,
    );
    assert.ok(llms[0].includes(`title="${catalogs.get(locale.code).meta.llmsLinkTitle}"`));
  }
});

test('language switcher on every page: 16 native names, current locale marked, separate from nav-links', () => {
  const names = [
    '中文',
    'English',
    'Français',
    'Deutsch',
    'Русский',
    'हिन्दी',
    'ไทย',
    'Tiếng Việt',
    'Bahasa Melayu',
    'العربية',
    'Español',
    'Português (Brasil)',
    '日本語',
    '한국어',
    'Bahasa Indonesia',
    'Türkçe',
  ];
  for (const { locale, html } of pages.values()) {
    const block = /<div class="lang-switch"[\s\S]*?<\/div>\s*<\/div>\s*<\/header>/.exec(html);
    assert.ok(block, `${locale.code}: language switcher missing from the header`);
    // Kept outside `<nav class="nav-links">` so the landing nav link order is untouched.
    const navBlock = /<nav class="nav-links"[\s\S]*?<\/nav>/.exec(html);
    assert.ok(
      navBlock && !navBlock[0].includes('lang-switch'),
      `${locale.code}: switcher must not be inside nav-links`,
    );
    assert.ok(
      html.indexOf('class="lang-switch"') < html.indexOf('</header>'),
      `${locale.code}: switcher in header`,
    );

    const links = [...block[0].matchAll(/<a\b([^>]*)>([^<]+)<\/a>/g)].map((m) => ({
      attrs: m[1],
      text: m[2],
    }));
    assert.equal(links.length, 16, `${locale.code}: 16 language links`);
    for (const target of locales) {
      const link = links.find((l) => l.text === target.name);
      assert.ok(link, `${locale.code}: missing native name ${target.name}`);
      assert.ok(
        link.attrs.includes(`href="${target.path}"`),
        `${locale.code}: ${target.name} href`,
      );
      assert.ok(
        link.attrs.includes(`lang="${target.code}"`),
        `${locale.code}: ${target.name} lang`,
      );
      assert.ok(
        link.attrs.includes(`hreflang="${target.code}"`),
        `${locale.code}: ${target.name} hreflang`,
      );
      const isCurrent = target.code === locale.code;
      assert.equal(
        link.attrs.includes('aria-current="page"'),
        isCurrent,
        `${locale.code}: aria-current only on ${target.code === locale.code ? 'current' : 'non-current'} link ${target.name}`,
      );
    }
    for (const name of names) {
      assert.ok(
        links.some((l) => l.text === name),
        `${locale.code}: native name ${name}`,
      );
    }
    // Summary shows the current locale's native name.
    const summary = /<summary><span class="lang-current">([^<]+)<\/span><\/summary>/.exec(block[0]);
    assert.ok(
      summary && summary[1] === locale.name,
      `${locale.code}: switcher summary shows ${locale.name}`,
    );
    assert.ok(
      html.includes(`aria-label="${catalogs.get(locale.code).a11y.languageSwitch}"`),
      `${locale.code}: switcher aria-label localized`,
    );
  }
});

test('every page stays offline self-contained: one style, beacon-only script, no external resources', () => {
  for (const { locale, html } of pages.values()) {
    assert.ok(!/<iframe\b/i.test(html), `${locale.code}: no iframe`);
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    assert.equal(styles.length, 1, `${locale.code}: exactly one inline <style>`);
    const css = styles[0][1];
    assert.ok(!/@import\b/i.test(css), `${locale.code}: no CSS @import`);
    assert.ok(!/url\(\s*['"]?(?:https?:)?\/\//i.test(css), `${locale.code}: no remote CSS url`);

    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
      (m) => !/type="application\/ld\+json"/.test(m[1]),
    );
    assert.equal(scripts.length, 1, `${locale.code}: exactly one executable <script>`);
    assert.equal(scripts[0][2].trim(), '', `${locale.code}: beacon must be external`);
    assert.match(scripts[0][1], /\bdefer\b/);
    assert.match(scripts[0][1], /src="https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js"/);
    assert.match(scripts[0][1], /data-cf-beacon='\{"token": "a90a214e0bc64ffe84a59f7c7497dccf"\}'/);

    // Resource-bearing attributes stay same-origin; only canonical / hreflang
    // links carry absolute URLs (they load nothing).
    const resourceTags =
      html.match(/<(?:link|img|source|video|audio|embed|object)\b[^>]*>/gi) ?? [];
    assert.ok(resourceTags.length > 0, `${locale.code}: brand imagery expected`);
    for (const tag of resourceTags) {
      if (/rel="(?:canonical|alternate)"/.test(tag)) continue;
      for (const match of tag.matchAll(/(?:src|href)="([^"]+)"/gi)) {
        const value = match[1];
        assert.ok(
          value.startsWith('/') || value.startsWith('data:'),
          `${locale.code}: same-origin resource expected, got ${value}`,
        );
      }
    }
    for (const match of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      const value = match[1];
      const ok =
        value.startsWith('#') ||
        value.startsWith('/') ||
        value.startsWith('https://') ||
        value.startsWith('mailto:');
      assert.ok(ok, `${locale.code}: unexpected link ${value}`);
    }
  }
});

test('JSON-LD parses on every page and its FAQ matches the visible FAQ and the catalog', () => {
  for (const { locale, html } of pages.values()) {
    const blocks = [
      ...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi),
    ];
    assert.equal(blocks.length, 1, `${locale.code}: exactly one JSON-LD block`);
    const data = JSON.parse(blocks[0][1]);
    const graph = data['@graph'] ?? [];
    assert.deepEqual(
      graph.map((node) => node['@type']),
      ['WebSite', 'SoftwareApplication', 'FAQPage'],
      `${locale.code}: JSON-LD graph types`,
    );
    const canonicalUrl = `${SOURCE}${locale.path}`;
    const site = graph[0];
    assert.equal(site.url, canonicalUrl, `${locale.code}: WebSite.url`);
    assert.equal(site['@id'], `${canonicalUrl}#website`);
    assert.deepEqual(site.inLanguage, catalogs.get(locale.code).jsonLd.inLanguage);
    const app = graph[1];
    assert.equal(app.url, canonicalUrl, `${locale.code}: SoftwareApplication.url`);
    assert.equal(app.license, 'https://github.com/flygpt-cc/Nini/blob/main/LICENSE');
    const faqNode = graph[2];
    assert.equal(faqNode['@id'], `${canonicalUrl}#faq`);

    const catalogItems = catalogs.get(locale.code).faq.items;
    assert.equal(catalogItems.length, 6, `${locale.code}: six FAQ items in the catalog`);
    const visibleQuestions = [
      ...html.matchAll(/<details class="faq-item">\s*<summary>([\s\S]*?)<\/summary>/g),
    ].map((m) => m[1].trim());
    const visibleAnswers = [
      ...html.matchAll(
        /<details class="faq-item">[\s\S]*?<div class="faq-answer">\s*<p>([\s\S]*?)<\/p>/g,
      ),
    ].map((m) => m[1].trim());
    assert.equal(visibleQuestions.length, 6, `${locale.code}: six visible FAQ items`);
    assert.deepEqual(
      faqNode.mainEntity.map((q) => q.name),
      visibleQuestions,
      `${locale.code}: FAQPage questions equal the visible FAQ`,
    );
    assert.deepEqual(
      faqNode.mainEntity.map((q) => q.acceptedAnswer.text),
      visibleAnswers,
      `${locale.code}: FAQPage answers equal the visible FAQ`,
    );
    assert.deepEqual(
      faqNode.mainEntity.map((q) => q.name),
      catalogItems.map((item) => item.question),
      `${locale.code}: visible FAQ questions equal the catalog`,
    );
    assert.deepEqual(
      faqNode.mainEntity.map((q) => q.acceptedAnswer.text),
      catalogItems.map((item) => item.answer),
      `${locale.code}: visible FAQ answers equal the catalog`,
    );
  }
});

test('ar is RTL and the shared CSS uses logical properties + explicit RTL flips', () => {
  const ar = pages.get('ar');
  assert.match(ar.html, /<html lang="ar" dir="rtl">/);
  assert.equal(ar.locale.ogLocale, 'ar_AR');
  // Only Arabic switches direction; every other locale stays LTR.
  for (const { locale, html } of pages.values()) {
    if (locale.code === 'ar') continue;
    assert.match(html, /<html lang="[^"]+" dir="ltr">/, `${locale.code} must stay ltr`);
    assert.ok(!/<html[^>]*dir="rtl"/.test(html), `${locale.code} html must not be rtl`);
  }
  const css = readFileSync(path.join(I18N_DIR, 'landing.css'), 'utf8');
  // No physical left/right layout properties that would break in RTL.
  assert.ok(!/border-left\s*:/.test(css), 'use border-inline-start, not border-left');
  assert.ok(!/padding-left\s*:/.test(css), 'use padding-inline-start, not padding-left');
  assert.ok(!/margin-left\s*:/.test(css), 'use margin-inline-start, not margin-left');
  assert.ok(
    !/text-align\s*:\s*(?:left|right)/.test(css),
    'text-align must stay centered or logical',
  );
  assert.ok(!/(?<!-)\bleft\s*:/.test(css), 'positioning uses inset-inline-start, not left');
  // The RTL-specific rules exist for arrows and code samples.
  assert.match(css, /\[dir='rtl'\] \.flow-arrow/);
  assert.match(css, /\[dir='rtl'\] code/);
  assert.match(css, /direction: ltr;/);
  // Every page inlines the same stylesheet (shared CSS single source).
  for (const { locale, html } of pages.values()) {
    assert.ok(
      html.includes("[dir='rtl'] code"),
      `${locale.code}: inline CSS carries the RTL rules`,
    );
  }
});

test('pt-BR keeps its hreflang tag and lower-case URL path', () => {
  const pt = pages.get('pt-BR');
  assert.equal(pt.locale.path, '/pt-br/');
  assert.equal(pt.locale.ogLocale, 'pt_BR');
  assert.equal(pt.locale.name, 'Português (Brasil)');
  assert.match(pt.html, /<link rel="canonical" href="https:\/\/nini\.flygpt\.cc\/pt-br\/" \/>/);
  assert.match(
    pt.html,
    /<link rel="alternate" hreflang="pt-BR" href="https:\/\/nini\.flygpt\.cc\/pt-br\/" \/>/,
  );
  assert.match(pt.html, /<meta property="og:locale" content="pt_BR" \/>/);
  assert.match(
    pt.html,
    /<a href="\/pt-br\/" lang="pt-BR" hreflang="pt-BR" aria-current="page">Português \(Brasil\)<\/a>/,
  );
});

test('zh-CN stays the default root page with the shared pitch and Chinese copy', () => {
  const zh = pages.get('zh-CN');
  assert.equal(zh.locale.path, '/');
  assert.match(zh.html, /<link rel="canonical" href="https:\/\/nini\.flygpt\.cc\/" \/>/);
  assert.match(zh.html, /<meta property="og:url" content="https:\/\/nini\.flygpt\.cc\/" \/>/);
  assert.match(
    zh.html,
    /<link rel="alternate" hreflang="x-default" href="https:\/\/nini\.flygpt\.cc\/" \/>/,
  );
  // The hero splits the pitch across two spans, so compare whitespace-free.
  assert.ok(stripTags(zh.html).replace(/\s+/g, '').includes('Agent留在你的机器上，会话跟着你走。'));
  const cjk = (zh.html.match(/[\u4e00-\u9fff]/g) ?? []).length;
  assert.ok(cjk > 900, `zh catalogue is complete Chinese copy, found ${cjk} CJK chars`);
});

test('generated pages are in sync with the catalogs (generator --check)', () => {
  const stale = checkAll(renderAll({ registry, catalogs, css: loadSources().css }));
  assert.deepEqual(
    stale.map((file) => path.relative(webDir, file)),
    [],
    'run: node apps/web/scripts/build-landing-i18n.mjs',
  );
  assert.equal(renderAll().size, 16, 'generator renders 16 pages');
});

test('catalog validator fails on missing keys, empty strings, wrong array lengths and bad markup', () => {
  const clone = () => JSON.parse(JSON.stringify(reference));

  const missing = clone();
  delete missing.meta.title;
  assert.ok(
    validateCatalog(reference, missing, 'xx').some(
      (msg) => msg.includes('meta.title') && msg.includes('missing key'),
    ),
    'missing key must fail',
  );

  const extra = clone();
  extra.meta.unexpected = 'x';
  assert.ok(
    validateCatalog(reference, extra, 'xx').some(
      (msg) => msg.includes('meta.unexpected') && msg.includes('unexpected key'),
    ),
    'extra key must fail',
  );

  const empty = clone();
  empty.nav.console = '   ';
  assert.ok(
    validateCatalog(reference, empty, 'xx').some(
      (msg) => msg.includes('nav.console') && msg.includes('must not be empty'),
    ),
    'empty string must fail',
  );

  const shortArray = clone();
  shortArray.hero.trust = shortArray.hero.trust.slice(0, 3);
  assert.ok(
    validateCatalog(reference, shortArray, 'xx').some(
      (msg) => msg.includes('hero.trust') && msg.includes('expected 4 items'),
    ),
    'wrong array length must fail',
  );

  const badMarkup = clone();
  badMarkup.quick.steps[1].body = '用 {code}nini status 确认它在跑';
  assert.ok(
    validateCatalog(reference, badMarkup, 'xx').some((msg) =>
      msg.includes('unbalanced {code}/{/code}'),
    ),
    'unbalanced {code} must fail',
  );

  const missingLink = clone();
  missingLink.faq.more = '完整列表见文档。';
  assert.ok(
    validateCatalog(reference, missingLink, 'xx').some(
      (msg) => msg.includes('faq.more') && msg.includes('{link}'),
    ),
    'faq.more must keep the {link} placeholder',
  );

  const faqCount = clone();
  faqCount.faq.items = faqCount.faq.items.slice(0, 5);
  assert.ok(
    validateCatalog(reference, faqCount, 'xx').some((msg) => msg.includes('faq.items')),
    'FAQ must have exactly 6 items',
  );

  assert.deepEqual(
    validateCatalog(reference, clone(), 'xx'),
    [],
    'untouched zh-CN catalog is valid',
  );
});
