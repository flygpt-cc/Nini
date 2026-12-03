#!/usr/bin/env node
/**
 * Headless check of the desktop start page's language switch.
 *
 * There is no DOM here (and adding one would add a dependency), so the check
 * runs on the same two things the page itself needs:
 *
 *  1. the `#nini-copy` JSON block — both languages, identical key sets;
 *  2. the `data-i18n*` bindings — every one resolves, and the *rendered* EN text
 *     of the page contains no CJK (the "switch to EN, assert no Chinese" gate).
 *
 * Exit code 0 = green. Run from anywhere:
 *
 *   node apps/desktop/scripts/check-start-ui-i18n.mjs            # or --quiet
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pagePath = join(here, '..', 'src-tauri', 'src', 'start_ui.html');
const quiet = process.argv.includes('--quiet');
const html = readFileSync(pagePath, 'utf8');

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const failures = [];
const fail = (message) => failures.push(message);

function extractCopy(source) {
  const marker = '<script type="application/json" id="nini-copy">';
  const start = source.indexOf(marker);
  if (start < 0) throw new Error('copy table marker not found');
  const bodyStart = start + marker.length;
  const end = source.indexOf('</script>', bodyStart);
  if (end < 0) throw new Error('copy table has no closing tag');
  return JSON.parse(source.slice(bodyStart, end));
}

function bindings(source) {
  const found = [];
  for (const attr of ['data-i18n', 'data-i18n-ph', 'data-i18n-aria']) {
    const pattern = new RegExp(`${attr}="([^"]+)"`, 'g');
    for (const match of source.matchAll(pattern)) {
      found.push({ attr, key: match[1] });
    }
  }
  return found;
}

let copy;
try {
  copy = extractCopy(html);
} catch (error) {
  console.error(`[start-ui-i18n] cannot read the copy table: ${error.message}`);
  process.exit(2);
}

const zh = copy.zh ?? {};
const en = copy.en ?? {};
const zhKeys = Object.keys(zh).sort();
const enKeys = Object.keys(en).sort();

if (zhKeys.join('\n') !== enKeys.join('\n')) {
  const missingEn = zhKeys.filter((key) => !(key in en));
  const missingZh = enKeys.filter((key) => !(key in zh));
  if (missingEn.length) fail(`en is missing: ${missingEn.join(', ')}`);
  if (missingZh.length) fail(`zh is missing: ${missingZh.join(', ')}`);
}
if (!zhKeys.length) fail('the zh table is empty');

const empty = (table, label) =>
  Object.entries(table)
    .filter(([, value]) => typeof value !== 'string' || value.trim() === '')
    .map(([key]) => `${label}:${key}`);
for (const key of empty(zh, 'zh')) fail(`${key} has no copy`);
for (const key of empty(en, 'en')) fail(`${key} has no copy`);

// The gate: with EN active, no visible string of the page may be Chinese.
const rendered = [];
for (const { attr, key } of bindings(html)) {
  const labels = { 'data-i18n': 'text', 'data-i18n-ph': 'placeholder', 'data-i18n-aria': 'aria' };
  for (const lang of ['zh', 'en']) {
    if (typeof copy[lang]?.[key] !== 'string') {
      fail(`${lang} is missing the ${labels[attr]} binding ${key}`);
    }
  }
  const text = en[key];
  if (typeof text === 'string') {
    rendered.push({ key, text });
    if (CJK.test(text)) fail(`EN ${key} still has CJK: ${JSON.stringify(text)}`);
  }
}

// Two promised invariants of the start page survive the language work.
if (!html.includes('value="wss://relay.flygpt.cc"')) fail('the relay field lost its default value');
if (!html.includes('data-lang-choice="en"') || !html.includes('data-lang-choice="zh"')) {
  fail('the 中 / EN switch is missing');
}
if (!html.includes('document.documentElement.lang')) fail('<html lang> is not synced');
if (!html.includes("invoke('nini_desktop_lang_set'") && !html.includes("call('nini_desktop_lang_set'")) {
  fail('the switch is not persisted through nini_desktop_lang_set');
}

if (!quiet) {
  console.log(`[start-ui-i18n] ${Object.keys(zh).length} keys in zh and en, ${rendered.length} bindings`);
  for (const { key, text } of rendered) {
    console.log(`  EN ${key.padEnd(18)} ${text.length > 72 ? text.slice(0, 69) + '...' : text}`);
  }
}

if (failures.length) {
  console.error(`[start-ui-i18n] FAIL (${failures.length})`);
  for (const message of failures) console.error(`  - ${message}`);
  process.exit(1);
}
console.log('[start-ui-i18n] PASS — every EN string is translated and the relay default is intact');
