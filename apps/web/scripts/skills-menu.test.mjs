#!/usr/bin/env node
/**
 * `@` menu — Skills half (pure, no browser).
 *
 *   node apps/web/scripts/skills-menu.test.mjs
 *
 * `src/lib/skillsMenu.ts` and `src/lib/composerTrigger.ts` are dependency-free
 * TypeScript, so node's type stripping imports them directly. Pinned here:
 *
 *   1. `@sk` / `@skill:` switch the panel to Skills alone (case-insensitive),
 *      while `@s` / `@ske` stay mixed so file completion keeps working;
 *   2. the endpoint body is parsed tolerantly (nameless rows dropped, duplicate
 *      names collapsed, `triggers` coerced);
 *   3. ranking: name-prefix hits first, then `source: "nini"` (`.nini/skills`),
 *      then opencode imports — and at most eight rows;
 *   4. description-only / trigger-only matches still show up;
 *   5. a pick inserts `@skill:<name> ` (trailing space, so the menu stays shut
 *      while the user keeps typing) replacing the whole `@` token;
 *   6. an empty registry yields no skills at all (the panel renders the
 *      「未安装 Skills」 hint from the i18n key, asserted below).
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const {
  SKILL_LIMIT,
  SKILL_PAGE,
  matchSkills,
  normalizeSkills,
  skillDetail,
  skillInsertion,
  skillQuery,
  skillSourceLabel,
} = await import(pathToFileURL(path.join(libDir, 'skillsMenu.ts')).href);
const { applyCompletion, findTrigger } = await import(
  pathToFileURL(path.join(libDir, 'composerTrigger.ts')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

/** A small registry that mirrors the two on-disk sources. */
const SKILLS = [
  { name: 'release-notes', description: 'Turn a git log into release notes', source: 'nini' },
  { name: 'deploy', description: 'Ship a service to k8s', source: 'opencode', triggers: ['k8s'] },
  { name: 'skill-runner', description: 'Run another skill', source: 'opencode' },
  { name: 'code-review', description: 'Review a diff before merging', source: 'nini' },
];

test('@sk and @skill: are skills-only; @s and @ske stay mixed', () => {
  assert.deepEqual(skillQuery('sk'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('SK'), { skillsOnly: true, needle: '' }, 'case-insensitive');
  assert.deepEqual(skillQuery('ski'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill:'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill:rel'), { skillsOnly: true, needle: 'rel' });
  assert.deepEqual(skillQuery('skill:rel '), { skillsOnly: true, needle: 'rel' });

  // A single `s` must not hide every file; `ske` is a real path prefix.
  assert.deepEqual(skillQuery('s'), { skillsOnly: false, needle: 's' });
  assert.deepEqual(skillQuery('ske'), { skillsOnly: false, needle: 'ske' });
  assert.deepEqual(skillQuery('co'), { skillsOnly: false, needle: 'co' });
  assert.deepEqual(skillQuery(''), { skillsOnly: false, needle: '' });
});

test('normalizeSkills drops junk rows and collapses duplicate names', () => {
  const parsed = normalizeSkills([
    { name: 'deploy', description: 'a', source: 'nini' },
    { name: ' deploy ', description: 'dup', source: 'opencode' },
    { name: '', description: 'nameless' },
    { description: 'no name at all' },
    null,
    'nope',
    { name: 'k8s', description: 42, source: 'opencode', triggers: ['ship', 7, null] },
  ]);
  assert.deepEqual(
    parsed.map((skill) => skill.name),
    ['deploy', 'k8s'],
  );
  assert.equal(parsed[0].description, 'a', 'first row wins on a name clash');
  assert.equal(parsed[1].description, '', 'a non-string description becomes empty');
  assert.deepEqual(parsed[1].triggers, ['ship'], 'non-string triggers are dropped');
  assert.deepEqual(normalizeSkills(undefined), []);
  assert.deepEqual(normalizeSkills({ items: [] }), [], 'a non-array body is empty, not a crash');
});

test('ranking: name prefix first, then .nini source, then opencode', () => {
  assert.deepEqual(
    matchSkills(SKILLS, '').map((skill) => skill.name),
    ['code-review', 'release-notes', 'deploy', 'skill-runner'],
  );
  // `sk` prefix beats alphabetical order (`deploy` never wins on source alone).
  assert.deepEqual(
    matchSkills(SKILLS, 'sk').map((skill) => skill.name),
    ['skill-runner'],
  );
  // Two prefix hits: `.nini` before opencode.
  const prefixBoth = [
    { name: 'review-imports', source: 'opencode' },
    { name: 'review-diff', source: 'nini' },
  ];
  assert.deepEqual(
    matchSkills(prefixBoth, 'review').map((skill) => skill.name),
    ['review-diff', 'review-imports'],
  );
  // A non-prefix match never outranks a prefix match, whatever the source.
  assert.deepEqual(
    matchSkills(
      [
        { name: 'ops-review', source: 'nini' },
        { name: 'review-diff', source: 'opencode', description: 'x' },
      ],
      'review',
    ).map((skill) => skill.name),
    ['review-diff', 'ops-review'],
  );
});

test('ranking: project > nini > remote (same prefix), and source labels render', () => {
  const mixed = [
    { name: 'remote-a', source: 'community' },
    { name: 'nini-a', source: 'nini' },
    { name: 'project-a', source: 'project' },
  ];
  // Alphabetical order would put nini-a first; source rank must win.
  assert.deepEqual(
    matchSkills(mixed, '').map((skill) => skill.name),
    ['project-a', 'nini-a', 'remote-a'],
  );

  const prefixMixed = [
    { name: 'lint-remote', source: 'remote' },
    { name: 'lint-nini', source: 'nini' },
    { name: 'lint-project', source: 'project' },
  ];
  assert.deepEqual(
    matchSkills(prefixMixed, 'lint').map((skill) => skill.name),
    ['lint-project', 'lint-nini', 'lint-remote'],
  );

  assert.equal(skillSourceLabel('project'), 'project');
  assert.equal(skillSourceLabel(' nini '), 'nini');
  assert.equal(skillSourceLabel('community'), 'community');
  assert.equal(skillSourceLabel(''), '');
  assert.equal(skillSourceLabel(undefined), '');
});

test('Composer paints the skill source badge (static wiring)', async () => {
  const composer = await readFile(
    path.resolve(here, '..', 'src', 'components', 'Composer.tsx'),
    'utf8',
  );
  assert.match(composer, /composer-menu-skill-source/);
  assert.match(composer, /skillSourceLabel\(row\.skill\.source\)/);
});

test('filtering is case-insensitive and covers description + triggers', () => {
  assert.deepEqual(
    matchSkills(SKILLS, 'RELEASE').map((skill) => skill.name),
    ['release-notes'],
  );
  assert.deepEqual(
    matchSkills(SKILLS, 'git log').map((skill) => skill.name),
    ['release-notes'],
    'description-only match',
  );
  assert.deepEqual(
    matchSkills(SKILLS, 'k8s').map((skill) => skill.name),
    ['deploy'],
    'trigger-only match',
  );
  assert.deepEqual(matchSkills(SKILLS, 'zzz'), []);
});

test('at most one page of rows, and an empty registry yields nothing', () => {
  const many = Array.from({ length: 20 }, (_, index) => ({
    name: `skill-${String(index).padStart(2, '0')}`,
    source: 'opencode',
  }));
  assert.equal(matchSkills(many, '').length, SKILL_PAGE);
  assert.equal(SKILL_PAGE, 10);
  assert.equal(SKILL_LIMIT, SKILL_PAGE, 'the old name stays an alias');
  assert.deepEqual(matchSkills([], 'sk'), []);
  assert.deepEqual(matchSkills([], ''), []);
});

test('a pick inserts `@skill:<name> ` and closes the trigger', () => {
  assert.equal(skillInsertion('release-notes'), '@skill:release-notes ');

  const text = 'summarise @rel';
  const trigger = findTrigger(text, text.length);
  assert.deepEqual(trigger, { kind: 'at', start: 10, query: 'rel' });
  const next = applyCompletion(text, text.length, trigger, skillInsertion('release-notes'));
  assert.equal(next.text, 'summarise @skill:release-notes ');
  assert.equal(next.caret, next.text.length, 'caret lands after the trailing space');
  assert.equal(findTrigger(next.text, next.caret), null, 'the menu does not re-open');

  // The explicit typed form replaces the same token, not a doubled prefix.
  const typed = '@skill:re';
  const typedTrigger = findTrigger(typed, typed.length);
  assert.deepEqual(typedTrigger, { kind: 'at', start: 0, query: 'skill:re' });
  assert.equal(
    applyCompletion(typed, typed.length, typedTrigger, skillInsertion('release-notes')).text,
    '@skill:release-notes ',
  );
});

test('skillDetail falls back to the placeholder and truncates one line', () => {
  setLang('zh');
  const placeholder = t('composer.skills.noDescription');
  assert.equal(skillDetail({ name: 'x' }, placeholder), placeholder);
  assert.equal(skillDetail({ name: 'x', description: '   ' }, placeholder), placeholder);
  assert.equal(
    skillDetail({ name: 'x', description: 'multi\nline   text' }, placeholder),
    'multi line text',
  );
  const long = 'a'.repeat(200);
  const clipped = skillDetail({ name: 'x', description: long }, placeholder, 20);
  assert.equal(clipped.length, 20);
  assert.ok(clipped.endsWith('…'));
});

test('menu copy exists in both languages', () => {
  setLang('zh');
  assert.equal(t('composer.menu.groupFiles'), '文件');
  assert.equal(t('composer.menu.groupSkills'), 'Skills');
  assert.equal(t('composer.skills.empty'), '未安装 Skills');
  setLang('en');
  assert.equal(t('composer.menu.groupFiles'), 'Files');
  assert.equal(t('composer.menu.groupSkills'), 'Skills');
  assert.equal(t('composer.skills.empty'), 'No skills installed');
  assert.equal(t('composer.skills.noDescription'), 'No description');
  setLang('zh');
});
