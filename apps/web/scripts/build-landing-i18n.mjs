#!/usr/bin/env node
/**
 * Multilingual landing page generator.
 *
 *   node apps/web/scripts/build-landing-i18n.mjs           # write generated pages
 *   node apps/web/scripts/build-landing-i18n.mjs --check   # verify pages are in sync (no writes)
 *
 * Sources (hand-edited):
 *   apps/web/i18n/landing/locales.json    locale registry (code / path / dir / ogLocale / native name)
 *   apps/web/i18n/landing/<code>.json     one catalog per locale (shape = zh-CN.json)
 *   apps/web/i18n/landing/landing.css     shared inline CSS
 *   apps/web/scripts/lib/landing-template.mjs   pure HTML renderer
 *
 * Outputs (generated, committed — Vite copies `public/` verbatim into `dist/`):
 *   apps/web/public/home.html             zh-CN  (served at `/`)
 *   apps/web/public/<segment>/index.html  15 non-zh locales (served at `/<segment>/`)
 *   apps/web/public/sitemap.xml           multilingual sitemap (16 URLs × 17 hreflang links)
 *   apps/web/public/<segment>/llms.txt    15 non-zh llms.txt briefs built from each catalog
 *                                         (the zh-CN brief `public/llms.txt` is hand-written
 *                                         and carries the language index for all 16 locales)
 *
 * To translate: edit only `apps/web/i18n/landing/<code>.json`, then re-run this
 * script (no flag). Missing/extra keys, wrong array lengths, empty strings and
 * unbalanced `{code}` markup fail validation with the exact key path.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { renderLandingPage, SITE_ORIGIN } from './lib/landing-template.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.resolve(here, '..');
export const I18N_DIR = path.join(WEB_DIR, 'i18n', 'landing');
export const PUBLIC_DIR = path.join(WEB_DIR, 'public');
const REFERENCE_LOCALE = 'zh-CN';

/** Paths whose value is a free-length array of strings instead of the zh length. */
const FLEXIBLE_STRING_ARRAYS = new Set(['jsonLd.inLanguage']);
/** Fields that must contain the `{link}` marker (anchor injected by the template). */
const LINK_FIELDS = new Set(['security.foot', 'faq.more']);

const failures = [];
const fail = (where, message) => failures.push(`${where}: ${message}`);

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

// The generated pages are written with LF. A Windows checkout whose
// `core.autocrlf=true` (the GitHub `windows-latest` runner) leaves CRLF on disk
// for both the sources we read and the pages we compare — that is the same
// text, not an out-of-sync page. Normalise every string that crosses the disk
// boundary so `--check` is a real signal on every platform instead of a
// per-locale false positive.
const normalizeEol = (text) => text.replaceAll('\r\n', '\n');

/**
 * Validate `actual` against the reference shape of `zh-CN.json`.
 * Reports every problem (missing key / extra key / type / array length / empty
 * string / bad placeholders) with the dotted key path.
 */
function validateShape(reference, actual, keyPath, localeCode) {
  const where = `${localeCode}.json#${keyPath || '<root>'}`;
  if (typeof reference === 'string') {
    if (typeof actual !== 'string') {
      fail(where, `expected string, got ${Array.isArray(actual) ? 'array' : typeof actual}`);
      return;
    }
    if (actual.trim() === '') {
      fail(where, 'must not be empty');
      return;
    }
    checkPlaceholders(actual, keyPath, where);
    return;
  }
  if (Array.isArray(reference)) {
    if (!Array.isArray(actual)) {
      fail(where, `expected array, got ${typeof actual}`);
      return;
    }
    if (FLEXIBLE_STRING_ARRAYS.has(keyPath)) {
      if (actual.length === 0) fail(where, 'must be a non-empty array');
      actual.forEach((item, i) => {
        if (typeof item !== 'string' || item.trim() === '') {
          fail(`${where}[${i}]`, 'expected non-empty string');
        }
      });
      return;
    }
    if (actual.length !== reference.length) {
      fail(where, `expected ${reference.length} items, got ${actual.length}`);
      return;
    }
    actual.forEach((item, i) => validateShape(reference[i], item, `${keyPath}[${i}]`, localeCode));
    return;
  }
  if (isPlainObject(reference)) {
    if (!isPlainObject(actual)) {
      fail(where, `expected object, got ${Array.isArray(actual) ? 'array' : typeof actual}`);
      return;
    }
    for (const key of Object.keys(reference)) {
      if (!(key in actual)) fail(`${localeCode}.json#${joinPath(keyPath, key)}`, 'missing key');
      else validateShape(reference[key], actual[key], joinPath(keyPath, key), localeCode);
    }
    for (const key of Object.keys(actual)) {
      if (!(key in reference))
        fail(`${localeCode}.json#${joinPath(keyPath, key)}`, 'unexpected key');
    }
    return;
  }
  fail(where, `unsupported reference type: ${typeof reference}`);
}

const joinPath = (base, key) => (base ? `${base}.${key}` : key);

const PLACEHOLDER_RE = /\{[^{}]*\}/g;
const ALLOWED_PLACEHOLDERS = new Set(['{code}', '{/code}', '{link}']);

function checkPlaceholders(value, keyPath, where) {
  const tokens = value.match(PLACEHOLDER_RE) ?? [];
  for (const token of tokens) {
    if (!ALLOWED_PLACEHOLDERS.has(token)) {
      fail(where, `unknown placeholder ${token} (allowed: {code} {/code} {link})`);
    }
  }
  // A stray `{` / `}` that is not part of an allowed token.
  const stripped = value.replace(PLACEHOLDER_RE, '');
  if (/[{}]/.test(stripped)) fail(where, 'unbalanced brace outside a placeholder');
  const opens = (value.match(/\{code\}/g) ?? []).length;
  const closes = (value.match(/\{\/code\}/g) ?? []).length;
  if (opens !== closes) fail(where, `unbalanced {code}/{/code} (${opens} open, ${closes} close)`);
  const firstClose = value.indexOf('{/code}');
  if (firstClose !== -1 && (opens === 0 || value.indexOf('{code}') > firstClose)) {
    fail(where, '{/code} appears before {code}');
  }
  const hasLink = value.includes('{link}');
  if (LINK_FIELDS.has(keyPath)) {
    if (!hasLink) fail(where, 'must contain the {link} placeholder');
    if ((value.match(/\{link\}/g) ?? []).length > 1) fail(where, 'at most one {link} placeholder');
  } else if (hasLink) {
    fail(where, '{link} is only allowed in security.foot and faq.more');
  }
}

export function validateLocales(registry) {
  if (!isPlainObject(registry) || !Array.isArray(registry.locales)) {
    throw new Error('locales.json: expected { site, locales: [...] }');
  }
  if (registry.site !== SITE_ORIGIN) {
    fail('locales.json#site', `expected ${SITE_ORIGIN}, got ${registry.site}`);
  }
  const { locales } = registry;
  const seenCodes = new Set();
  const seenPaths = new Set();
  let hasRoot = false;
  for (const [i, entry] of locales.entries()) {
    const where = `locales.json#locales[${i}]`;
    for (const field of ['code', 'path', 'dir', 'ogLocale', 'name']) {
      if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
        fail(where, `missing ${field}`);
      }
    }
    if (seenCodes.has(entry.code)) fail(where, `duplicate code ${entry.code}`);
    if (seenPaths.has(entry.path)) fail(where, `duplicate path ${entry.path}`);
    seenCodes.add(entry.code);
    seenPaths.add(entry.path);
    if (!/^\/(?:[a-z]+(?:-[a-z]+)?\/)?$/.test(entry.path)) {
      fail(where, `path must be "/" or "/<lowercase-segment>/", got ${entry.path}`);
    }
    if (entry.path === '/') {
      hasRoot = true;
      if (entry.code !== REFERENCE_LOCALE)
        fail(where, `root path "/" is reserved for ${REFERENCE_LOCALE}`);
    }
    if (!['ltr', 'rtl'].includes(entry.dir))
      fail(where, `dir must be ltr or rtl, got ${entry.dir}`);
    if (entry.code === 'ar' && entry.dir !== 'rtl') fail(where, 'ar must be rtl');
    if (entry.code !== 'ar' && entry.dir !== 'ltr') fail(where, `${entry.code} must be ltr`);
    if (!/^[a-z]{2,3}_[A-Z]{2}$/.test(entry.ogLocale)) {
      fail(where, `ogLocale must look like ll_CC, got ${entry.ogLocale}`);
    }
  }
  if (!hasRoot) fail('locales.json#locales', 'missing the root locale zh-CN at "/"');
  if (seenCodes.size !== 16)
    fail('locales.json#locales', `expected 16 locales, got ${seenCodes.size}`);
  if (!seenCodes.has('pt-BR'))
    fail('locales.json#locales', 'pt-BR must keep hreflang code "pt-BR"');
  return { ...registry };
}

/** Locally-accumulating wrapper around validateShape (used by tests too). */
export function validateCatalog(reference, catalog, localeCode) {
  const start = failures.length;
  validateShape(reference, catalog, '', localeCode);
  if (Array.isArray(catalog?.faq?.items) && catalog.faq.items.length !== 6) {
    fail(`${localeCode}.json#faq.items`, `expected 6 FAQ items, got ${catalog.faq.items.length}`);
  }
  return failures.splice(start);
}

/** Load + validate everything; throws with a list of problems when invalid. */
export function loadSources() {
  failures.length = 0;
  const registry = validateLocales(readJson(path.join(I18N_DIR, 'locales.json')));
  const reference = readJson(path.join(I18N_DIR, `${REFERENCE_LOCALE}.json`));
  const css = normalizeEol(readFileSync(path.join(I18N_DIR, 'landing.css'), 'utf8'));
  const catalogs = new Map();
  for (const locale of registry.locales) {
    const file = path.join(I18N_DIR, `${locale.code}.json`);
    if (!existsSync(file)) {
      fail(`apps/web/i18n/landing/${locale.code}.json`, 'catalog file is missing');
      continue;
    }
    let catalog;
    try {
      catalog = readJson(file);
    } catch (err) {
      fail(`${locale.code}.json`, `invalid JSON: ${err.message}`);
      continue;
    }
    validateCatalog(reference, catalog, locale.code);
    catalogs.set(locale.code, catalog);
  }
  if (failures.length > 0) {
    const err = new Error(`landing i18n validation failed:\n  - ${failures.join('\n  - ')}`);
    err.failures = [...failures];
    throw err;
  }
  return { registry, reference, catalogs, css };
}

/** Render every locale page in memory: Map<absolutePath, html>. */
export function renderAll({ registry, catalogs, css } = loadSources()) {
  const pages = new Map();
  for (const locale of registry.locales) {
    const html = renderLandingPage({
      locale,
      catalog: catalogs.get(locale.code),
      locales: registry.locales,
      css,
    });
    if (html.includes('{code}') || html.includes('{/code}') || html.includes('{link}')) {
      throw new Error(`${locale.code}: unrendered placeholder left in output`);
    }
    const outFile =
      locale.path === '/'
        ? path.join(PUBLIC_DIR, 'home.html')
        : path.join(PUBLIC_DIR, locale.path.slice(1, -1), 'index.html');
    pages.set(outFile, html);
  }
  return pages;
}

/** Date stamped into every `<lastmod>` in sitemap.xml (single value, deterministic for --check). */
export const SITEMAP_LASTMOD = '2026-12-25';

const GITHUB_URL = 'https://github.com/flygpt-cc/Nini';
const LICENSE_URL = 'https://github.com/flygpt-cc/Nini/blob/main/LICENSE';
const SECURITY_DOC_URL =
  'https://github.com/flygpt-cc/Nini/blob/main/docs/adr/0002-relay-security.md';

export function writeAll(pages = renderAll(), geo = renderGeoAll()) {
  const written = [];
  for (const [file, content] of [...pages, ...geo]) {
    const previous = existsSync(file) ? normalizeEol(readFileSync(file, 'utf8')) : null;
    if (previous === normalizeEol(content)) continue;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    written.push(file);
  }
  return written;
}

export function checkAll(pages = renderAll(), geo = renderGeoAll()) {
  const stale = [];
  for (const [file, content] of [...pages, ...geo]) {
    const previous = existsSync(file) ? normalizeEol(readFileSync(file, 'utf8')) : null;
    if (previous !== normalizeEol(content)) stale.push(file);
  }
  return stale;
}

// ------------------------------------------------------------------ GEO layer

/**
 * Convert catalog inline markup to Markdown: `{code}x{/code}` → `` `x` ``.
 * (Only `{code}` pairs appear in the fields copied into llms.txt.)
 */
export function catalogMarkdown(value) {
  return String(value).replaceAll('{code}', '`').replaceAll('{/code}', '`');
}

/** Multilingual sitemap: one `<url>` per locale, each listing all 16 + x-default alternates. */
export function renderSitemap(registry) {
  const { locales } = registry;
  const alternates = [
    ...locales.map(
      (entry) =>
        `    <xhtml:link rel="alternate" hreflang="${entry.code}" href="${SITE_ORIGIN}${entry.path}"/>`,
    ),
    `    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_ORIGIN}/"/>`,
  ];
  const urls = locales.map((entry) => {
    const loc = `${SITE_ORIGIN}${entry.path}`;
    const priority = entry.path === '/' ? '1.0' : '0.8';
    return [
      '  <url>',
      `    <loc>${loc}</loc>`,
      `    <lastmod>${SITEMAP_LASTMOD}</lastmod>`,
      '    <changefreq>weekly</changefreq>',
      `    <priority>${priority}</priority>`,
      ...alternates,
      '  </url>',
    ].join('\n');
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">`,
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}

/**
 * Per-locale llms.txt (llmstxt.org shape), built only from that locale's catalog
 * so it follows the translation automatically: `# Nini`, `>` blockquote summary,
 * FAQ (6 Q/A), security boundaries (7) + foot, and absolute links.
 */
export function renderLocaleLlms(locale, catalog) {
  const siteUrl = `${SITE_ORIGIN}${locale.path}`;
  const llmsUrl = `${SITE_ORIGIN}${locale.path}llms.txt`;
  const md = catalogMarkdown;
  const foot = md(catalog.security.foot).replace(
    '{link}',
    `[docs/adr/0002-relay-security.md](${SECURITY_DOC_URL})`,
  );

  const lines = [
    '# Nini',
    '',
    `> ${md(catalog.meta.description)}`,
    '',
    md(catalog.jsonLd.appDescription),
    '',
    `- ${catalog.footer.links.license}: ${LICENSE_URL}`,
    `- ${catalog.footer.links.github}: ${GITHUB_URL}`,
    `- ${locale.name}: ${siteUrl}`,
    `- llms.txt: ${llmsUrl}`,
    '',
    `## ${catalog.nav.faq}`,
    '',
  ];
  for (const item of catalog.faq.items) {
    lines.push(`### ${md(item.question)}`, '', md(item.answer), '');
  }
  lines.push(`## ${catalog.nav.security}`, '', md(catalog.security.boundsSummary), '');
  for (const bound of catalog.security.bounds) {
    lines.push(`- ${md(bound)}`);
  }
  lines.push('', foot, '', '## Optional', '');
  lines.push(`- [${catalog.footer.links.github}](${GITHUB_URL})`);
  lines.push(`- [${catalog.footer.links.license}](${LICENSE_URL})`, '');

  const text = lines.join('\n');
  if (/[{}]/.test(text)) {
    throw new Error(`${locale.code}: unrendered placeholder left in llms.txt`);
  }
  if (/\b(?:undefined|null)\b/.test(text)) {
    throw new Error(`${locale.code}: undefined/null leaked into llms.txt`);
  }
  return text;
}

/** Render the generated GEO files in memory: Map<absolutePath, text>. */
export function renderGeoAll(sources = loadSources()) {
  const { registry, catalogs } = sources;
  const files = new Map();
  files.set(path.join(PUBLIC_DIR, 'sitemap.xml'), renderSitemap(registry));
  for (const locale of registry.locales) {
    if (locale.path === '/') continue; // zh-CN brief is hand-written public/llms.txt
    const catalog = catalogs.get(locale.code);
    const file = path.join(PUBLIC_DIR, locale.path.slice(1, -1), 'llms.txt');
    files.set(file, renderLocaleLlms(locale, catalog));
  }
  return files;
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const check = process.argv.includes('--check');
  try {
    const sources = loadSources();
    const pages = renderAll(sources);
    const geo = renderGeoAll(sources);
    if (check) {
      const stale = checkAll(pages, geo);
      if (stale.length > 0) {
        console.error(
          `landing i18n out of sync (${stale.length} file(s)) — run: node apps/web/scripts/build-landing-i18n.mjs\n` +
            stale.map((file) => `  - ${path.relative(WEB_DIR, file)}`).join('\n'),
        );
        process.exit(1);
      }
      console.log(
        `landing i18n in sync: ${pages.size} pages + ${geo.size} geo files (${sources.registry.locales.length} locales)`,
      );
    } else {
      const written = writeAll(pages, geo);
      console.log(
        `landing i18n generated: ${pages.size} pages + ${geo.size} geo files ` +
          `(${sources.registry.locales.length} locales), ${written.length} updated`,
      );
      for (const file of written) console.log(`  wrote ${path.relative(WEB_DIR, file)}`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
