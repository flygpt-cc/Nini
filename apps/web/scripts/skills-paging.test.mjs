#!/usr/bin/env node
/**
 * `@` menu — Skills paging (pure, no browser).
 *
 *   node apps/web/scripts/skills-paging.test.mjs
 *
 * `src/lib/skillsMenu.ts` and `src/lib/i18n.ts` are dependency-free
 * TypeScript, so node's type stripping imports them directly. Pinned here:
 *
 *   1. `pageSkills(ranked, 0, 10)` returns the first ten rows, `hasMore` and
 *      `remaining = total - 10`;
 *   2. the second page is rows 11–20 — concatenated they equal the first 20,
 *      with no duplicate and nothing skipped;
 *   3. the last page flips `hasMore` to false and `remaining` to 0 (a page past
 *      the end is empty, not a crash);
 *   4. fewer rows than a page fits in one page with `hasMore: false`;
 *   5. a query change rewinds the page to 0 (the reset lives in `Composer.tsx`
 *      next to the cursor reset; asserted from the source, as agreed);
 *   6. the footer copy exists in both languages
 *      (`还有 {n} 个 · 继续滚动` / `{n} more · keep scrolling`);
 *   7. regression: `skillQuery()`'s `skillsOnly` rule and `skillInsertion()`
 *      are unchanged by the paging work.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const libDir = path.join(webDir, 'src', 'lib');

const { SKILL_PAGE, pageSkills, rankSkills, skillInsertion, skillQuery } = await import(
  pathToFileURL(path.join(libDir, 'skillsMenu.ts')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

/** A deterministic registry large enough to page through (49 = the real count). */
const registry = (count) =>
  Array.from({ length: count }, (_, index) => ({
    name: `skill-${String(index).padStart(2, '0')}`,
    description: `skill number ${index}`,
    source: 'opencode',
  }));

test('page 0 returns the first ten rows and reports what is left', () => {
  // `matchSkills` no longer caps; `rankSkills` gives the full ranked list.
  const ranked = rankSkills(registry(49), '');
  assert.equal(ranked.length, 49, 'ranking is uncapped');

  const first = pageSkills(ranked, 0, SKILL_PAGE);
  assert.equal(SKILL_PAGE, 10);
  assert.deepEqual(
    first.items.map((skill) => skill.name),
    [
      'skill-00',
      'skill-01',
      'skill-02',
      'skill-03',
      'skill-04',
      'skill-05',
      'skill-06',
      'skill-07',
      'skill-08',
      'skill-09',
    ],
  );
  assert.equal(first.total, 49);
  assert.equal(first.offset, 0);
  assert.equal(first.hasMore, true);
  assert.equal(first.remaining, 49 - 10);
});

test('page 1 is rows 11–20; the two pages concatenate with no gap or repeat', () => {
  const ranked = rankSkills(registry(49), '');
  const first = pageSkills(ranked, 0, 10);
  const second = pageSkills(ranked, 1, 10);

  assert.equal(second.offset, 10);
  assert.deepEqual(second.items[0].name, 'skill-10', 'second page starts at row 11');
  assert.deepEqual(second.items.at(-1).name, 'skill-19');

  // No overlap, nothing skipped: page0 + page1 === ranked.slice(0, 20).
  const joined = [...first.items, ...second.items].map((skill) => skill.name);
  assert.deepEqual(
    joined,
    ranked.slice(0, 20).map((skill) => skill.name),
  );
  assert.equal(new Set(joined).size, 20, 'no duplicate row');
  assert.equal(second.hasMore, true, '29 rows still off-screen');
  assert.equal(second.remaining, 29);
});

test('the last page closes paging: hasMore false, remaining 0', () => {
  const ranked = rankSkills(registry(25), '');
  const last = pageSkills(ranked, 2, 10); // rows 21–25
  assert.deepEqual(
    last.items.map((skill) => skill.name),
    ['skill-20', 'skill-21', 'skill-22', 'skill-23', 'skill-24'],
  );
  assert.equal(last.hasMore, false);
  assert.equal(last.remaining, 0);
  assert.equal(last.offset, 20);

  // One page past the end is empty, still not a crash.
  const past = pageSkills(ranked, 3, 10);
  assert.deepEqual(past.items, []);
  assert.equal(past.hasMore, false);
  assert.equal(past.remaining, 0);
});

test('fewer rows than a page fit in one page with no "more"', () => {
  const ranked = rankSkills(registry(4), '');
  const only = pageSkills(ranked, 0, SKILL_PAGE);
  assert.equal(only.items.length, 4);
  assert.equal(only.total, 4);
  assert.equal(only.hasMore, false);
  assert.equal(only.remaining, 0);
});

test('a query change rewinds paging to page 0', async () => {
  const source = await readFile(path.join(webDir, 'src', 'components', 'Composer.tsx'), 'utf8');
  // The reset must sit in the same effect as the cursor reset, keyed on the
  // trigger query — that is exactly "typing more rewinds the page".
  const effect = /useEffect\(\(\) => \{([\s\S]*?)\}, \[([^\]]*trigger\?\.query[^\]]*)\]\);/.exec(
    source,
  );
  assert.ok(effect, 'an effect keyed on `trigger.query` exists in Composer.tsx');
  assert.match(effect[1], /setActive\(0\)/, 'same effect resets the cursor');
  assert.match(effect[1], /setSkillPage\(0\)/, 'same effect rewinds the page');
  assert.match(effect[1], /scrollTop = 0/, 'and scrolls the menu back to the top');
  assert.ok(
    /setSkillPage\(\(page\) => page \+ 1\)/.test(source),
    'appending a page bumps `skillPage` via the functional updater',
  );
});

test('the paging footer exists in both languages', () => {
  setLang('zh');
  assert.equal(t('composer.skills.more', { n: 39 }), '还有 39 个 · 继续滚动');
  assert.equal(t('composer.skills.total', { n: 49 }), '共 49 个');
  setLang('en');
  assert.equal(t('composer.skills.more', { n: 39 }), '39 more · keep scrolling');
  assert.equal(t('composer.skills.total', { n: 49 }), '49 total');
  setLang('zh');
});

test('regression: skillsOnly classification and the inserted text are unchanged', () => {
  assert.deepEqual(skillQuery('sk'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill:rel'), { skillsOnly: true, needle: 'rel' });
  assert.deepEqual(skillQuery('s'), { skillsOnly: false, needle: 's' });
  assert.deepEqual(skillQuery('ske'), { skillsOnly: false, needle: 'ske' });
  assert.equal(skillInsertion('release-notes'), '@skill:release-notes ');
});
