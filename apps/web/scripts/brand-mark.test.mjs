#!/usr/bin/env node
/**
 * T402 — the console's brand mark and the positioning line (no browser, no
 * bundler).
 *
 *   node apps/web/scripts/brand-mark.test.mjs
 *
 * What must hold:
 *
 *   1. the four places that used to draw an inline letter square go through
 *      `BrandMark` (the mark is the published asset, not a text glyph), and the
 *      old `logo-mark` box is gone from both the components and the stylesheet;
 *   2. the component points at the two files that actually ship under
 *      `public/brand/` (absolute `/brand/…`, like the favicon), and the light
 *      variant is switched by the console's `[data-theme]`, not by
 *      `prefers-color-scheme` (the theme is a user choice — see `lib/theme.ts`);
 *   3. `connect.subtitle` carries the positioning line from
 *      `docs/brand/POSITIONING-v2.md` **verbatim** in both languages. It is a
 *      frozen sentence: a reworded slogan is a copy bug, not a style choice.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');

const read = (relative) => readFileSync(path.join(webDir, relative), 'utf8');

const { MESSAGES } = await import(pathToFileURL(path.join(webDir, 'src/lib/i18n.ts')).href);

/** Every call site the placeholder occupied before T402. */
const CALL_SITES = [
  'src/components/AppLayout.tsx',
  'src/components/HostSetup.tsx',
  'src/components/ConnectPage.tsx',
  'src/App.tsx',
];

test('every placeholder site renders <BrandMark>, none draws the letter box', () => {
  for (const file of CALL_SITES) {
    const source = read(file);
    assert.match(source, /<BrandMark(\s|\/|>)/, `${file} must render <BrandMark>`);
    assert.ok(!source.includes('logo-mark'), `${file} still uses the old .logo-mark box`);
    assert.ok(!source.includes('boot-skeleton-mark'), `${file} still uses the skeleton letter box`);
  }
  // Sizes are the ones the old boxes had (34 / 24), so no layout moves.
  assert.match(read('src/components/AppLayout.tsx'), /<BrandMark size="sm" \/>/);
  assert.match(read('src/components/HostSetup.tsx'), /<BrandMark size="sm" \/>/);
  assert.match(read('src/components/ConnectPage.tsx'), /<BrandMark \/>/);
  assert.match(read('src/App.tsx'), /<BrandMark \/>/);
});

test('the stylesheet drops the letter square and keeps the 34 / 24 boxes', () => {
  const css = read('src/index.css');
  assert.ok(!/\.logo-mark\b/.test(css), '.logo-mark rules must be gone');
  assert.ok(!/\.boot-skeleton-mark\b/.test(css), '.boot-skeleton-mark rules must be gone');
  const mark = /\.brand-mark \{([^}]*)\}/.exec(css);
  assert.ok(mark, '.brand-mark rule is missing');
  assert.match(mark[1], /width: 34px/);
  assert.match(mark[1], /height: 34px/);
  const small = /\.brand-mark\.is-sm \{([^}]*)\}/.exec(css);
  assert.ok(small, '.brand-mark.is-sm rule is missing');
  assert.match(small[1], /width: 24px/);
  assert.match(small[1], /height: 24px/);
});

test('the mark is the published asset, switched by data-theme (not the OS query)', () => {
  const component = read('src/components/BrandMark.tsx');
  // Comments explain *why* the OS query is the wrong tool; only code counts.
  const code = component.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const variant of ['mark-dark', 'mark-light']) {
    assert.ok(
      existsSync(path.join(webDir, 'public/brand', `${variant}.svg`)),
      `${variant}.svg ships`,
    );
    assert.match(code, new RegExp(`src="/brand/${variant}\\.svg"`), `absolute ${variant} url`);
  }
  // A relative `./brand/…` 404s on nested SPA routes; `prefers-color-scheme`
  // contradicts a user-picked theme.
  assert.ok(!/["']\.\/brand\//.test(code), 'use the absolute /brand/… path');
  assert.ok(!code.includes('prefers-color-scheme'), 'the switch belongs to [data-theme]');

  const css = read('src/index.css');
  assert.match(css, /:root\[data-theme='light'\] \.brand-mark \.brand-mark-img\.is-dark \{/);
  assert.match(css, /:root\[data-theme='light'\] \.brand-mark \.brand-mark-img\.is-light \{/);
  assert.ok(!/\.brand-mark[^{]*prefers-color-scheme/.test(css));
});

test('connect.subtitle is the positioning line, verbatim, in both languages', () => {
  const entry = MESSAGES['connect.subtitle'];
  assert.ok(entry, 'connect.subtitle must exist');
  assert.equal(entry.zh, 'Agent 留在你的机器上，会话跟着你走。');
  assert.equal(entry.en, 'Your agent stays on your machine. The session goes with you.');
});
