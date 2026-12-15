#!/usr/bin/env node
/**
 * Mobile `@` menu — Skills half (no device, no Metro).
 *
 *   node apps/mobile/scripts/skills-menu.test.mjs
 *
 * `src/composer/skills.ts` and `src/composer/menu-rows.ts` are dependency-free
 * TypeScript, so `tsc` compiles them (plus `src/i18n.ts`) and node imports the
 * output — the test sees exactly the code the app runs. The assertions are
 * ported from the web suite (`apps/web/scripts/skills-menu.test.mjs` +
 * `skills-paging.test.mjs`) so both surfaces answer `@sk` the same way:
 *
 *   1. `skillQuery`: `@skill:` / `@skill:rel` / `@sk` / `@skill` are Skills
 *      only; `@s` / `@re` / `@ske` stay mixed so file completion keeps working;
 *   2. `rankSkills`: name-prefix hits first, then `.nini` (`source: "nini"`),
 *      then opencode, then the lowercased name;
 *   3. `pageSkills`: 10 per page, page 0 + page 1 == rows 1–20, the last page
 *      closes paging, a page past the end is empty (never a crash);
 *   4. `skillInsertion`: `@skill:<name> ` with the trailing space;
 *   5. the menu merge: `@sk` produces **no file row**, a mixed query keeps the
 *      file rows + a Skills group, a failed fetch degrades to a readable hint;
 *   6. the new copy exists in both languages.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-skills-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// CommonJS output, so the extensionless relative imports the app uses
// (`./skills`, `../i18n`) resolve inside the temp directory.
execFileSync(
  tscBin,
  [
    path.join(srcDir, 'composer', 'skills.ts'),
    path.join(srcDir, 'composer', 'menu-rows.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--target',
    'es2022',
    '--skipLibCheck',
  ],
  { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] },
);

const require = createRequire(import.meta.url);
const skills = require(path.join(outDir, 'composer', 'skills.js'));
const menu = require(path.join(outDir, 'composer', 'menu-rows.js'));
const i18n = require(path.join(outDir, 'i18n.js'));

const { SKILL_PAGE, normalizeSkills, pageSkills, rankSkills, skillInsertion, skillQuery, skillSourceLabel } = skills;
const { atMenuRows } = menu;
const { setLang, t } = i18n;

/** A small registry that mirrors the two on-disk sources. */
const SKILLS = [
  { name: 'release-notes', description: 'Turn a git log into release notes', source: 'nini' },
  { name: 'deploy', description: 'Ship a service to k8s', source: 'opencode', triggers: ['k8s'] },
  { name: 'skill-runner', description: 'Run another skill', source: 'opencode' },
  { name: 'code-review', description: 'Review a diff before merging', source: 'nini' },
];

const FILES = [
  { path: 'sketch.md', kind: 'file' },
  { path: 'src/release.ts', kind: 'file' },
];

test('skillQuery: @sk / @skill: are skills-only, @s / @re stay mixed', () => {
  assert.deepEqual(skillQuery('sk'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('SK'), { skillsOnly: true, needle: '' }, 'case-insensitive');
  assert.deepEqual(skillQuery('ski'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill:'), { skillsOnly: true, needle: '' });
  assert.deepEqual(skillQuery('skill:rel'), { skillsOnly: true, needle: 'rel' });
  assert.deepEqual(skillQuery('skill:rel '), { skillsOnly: true, needle: 'rel' });

  // A single `s` must not hide every file; `ske` / `re` are real path prefixes.
  assert.deepEqual(skillQuery('s'), { skillsOnly: false, needle: 's' });
  assert.deepEqual(skillQuery('ske'), { skillsOnly: false, needle: 'ske' });
  assert.deepEqual(skillQuery('re'), { skillsOnly: false, needle: 're' });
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

test('rankSkills: name prefix first, then .nini source, then opencode', () => {
  // `@` with no needle: every skill, `.nini` first, alphabetical inside a source.
  assert.deepEqual(
    rankSkills(SKILLS, '').map((skill) => skill.name),
    ['code-review', 'release-notes', 'deploy', 'skill-runner'],
  );
  // `sk` prefix beats alphabetical order (`deploy` never wins on source alone).
  assert.deepEqual(
    rankSkills(SKILLS, 'sk').map((skill) => skill.name),
    ['skill-runner'],
  );
  // Two prefix hits: `.nini` before opencode.
  const prefixBoth = [
    { name: 'review-imports', source: 'opencode' },
    { name: 'review-diff', source: 'nini' },
  ];
  assert.deepEqual(
    rankSkills(prefixBoth, 'review').map((skill) => skill.name),
    ['review-diff', 'review-imports'],
  );
  // A non-prefix match never outranks a prefix match, whatever the source.
  assert.deepEqual(
    rankSkills(
      [
        { name: 'ops-review', source: 'nini' },
        { name: 'review-diff', source: 'opencode', description: 'x' },
      ],
      'review',
    ).map((skill) => skill.name),
    ['review-diff', 'ops-review'],
  );
  // Case-insensitive, and it covers description + triggers.
  assert.deepEqual(
    rankSkills(SKILLS, 'RELEASE').map((skill) => skill.name),
    ['release-notes'],
  );
  assert.deepEqual(
    rankSkills(SKILLS, 'git log').map((skill) => skill.name),
    ['release-notes'],
    'description-only match',
  );
  assert.deepEqual(
    rankSkills(SKILLS, 'k8s').map((skill) => skill.name),
    ['deploy'],
    'trigger-only match',
  );
  assert.deepEqual(rankSkills(SKILLS, 'zzz'), []);
});

test('rankSkills: project > nini > remote, and rows carry the source label', () => {
  const mixed = [
    { name: 'remote-a', source: 'community' },
    { name: 'nini-a', source: 'nini' },
    { name: 'project-a', source: 'project' },
  ];
  assert.deepEqual(
    rankSkills(mixed, '').map((skill) => skill.name),
    ['project-a', 'nini-a', 'remote-a'],
  );
  assert.deepEqual(
    rankSkills(
      [
        { name: 'lint-remote', source: 'remote' },
        { name: 'lint-nini', source: 'nini' },
        { name: 'lint-project', source: 'project' },
      ],
      'lint',
    ).map((skill) => skill.name),
    ['lint-project', 'lint-nini', 'lint-remote'],
  );
  assert.equal(skillSourceLabel('project'), 'project');
  assert.equal(skillSourceLabel(' nini '), 'nini');
  assert.equal(skillSourceLabel('community'), 'community');
  assert.equal(skillSourceLabel(''), '');

  setLang('zh');
  const menu = atMenuRows({
    query: 'sk',
    files: [],
    searching: false,
    searchFailed: false,
    skills: mixed,
    skillsFailed: false,
  });
  const rows = menu.rows.filter((row) => row.kind === 'skill');
  assert.deepEqual(
    rows.map((row) => [row.label, row.source]),
    [
      ['project-a', 'project'],
      ['nini-a', 'nini'],
      ['remote-a', 'community'],
    ],
  );
});

test('ComposerMenu paints the row source badge', () => {
  const cm = readFileSync(path.join(srcDir, 'components', 'ComposerMenu.tsx'), 'utf8');
  assert.match(cm, /row\.kind === 'skill' && row\.source/);
  assert.match(cm, /\{row\.source\}/);
  assert.match(cm, /source:\s*\{/);
});

test('pageSkills: ten per page, contiguous, and a clean end', () => {
  const registry = Array.from({ length: 25 }, (_, index) => ({
    name: `skill-${String(index).padStart(2, '0')}`,
    source: 'opencode',
  }));
  const ranked = rankSkills(registry, '');
  assert.equal(ranked.length, 25);

  const first = pageSkills(ranked, 0, SKILL_PAGE);
  assert.equal(SKILL_PAGE, 10);
  assert.equal(first.items.length, 10);
  assert.equal(first.items[0].name, 'skill-00');
  assert.equal(first.items.at(-1).name, 'skill-09');
  assert.equal(first.total, 25);
  assert.equal(first.hasMore, true);
  assert.equal(first.remaining, 15);

  const second = pageSkills(ranked, 1, SKILL_PAGE);
  assert.equal(second.offset, 10);
  assert.deepEqual(
    [...first.items, ...second.items].map((skill) => skill.name),
    ranked.slice(0, 20).map((skill) => skill.name),
    'page 0 + page 1 == rows 1–20, no gap and no repeat',
  );

  const last = pageSkills(ranked, 2, SKILL_PAGE);
  assert.equal(last.items.length, 5);
  assert.equal(last.hasMore, false);
  assert.equal(last.remaining, 0);

  const past = pageSkills(ranked, 3, SKILL_PAGE);
  assert.deepEqual(past.items, []);
  assert.equal(past.hasMore, false);
  assert.equal(past.remaining, 0);

  // Fewer rows than a page fit in one page with no "more".
  const small = pageSkills(rankSkills(SKILLS, 'release'), 0);
  assert.equal(small.items.length, 1);
  assert.equal(small.hasMore, false);
});

test('skillInsertion pads with a trailing space', () => {
  assert.equal(skillInsertion('release-notes'), '@skill:release-notes ');
  assert.equal(skillInsertion('  deploy  '), '@skill:deploy ');
});

test('@sk drops file rows; a plain query keeps files + a Skills group', () => {
  setLang('zh');

  const only = atMenuRows({
    query: 'sk',
    files: FILES,
    searching: false,
    searchFailed: false,
    skills: SKILLS,
    skillsFailed: false,
  });
  assert.equal(only.skillsOnly, true);
  assert.equal(
    only.rows.filter((row) => row.kind === 'file').length,
    0,
    '`@sk` must not paint a single file row',
  );
  // `@sk` carries no needle (`skillQuery('sk').needle === ''`), so it lists the
  // whole registry in rank order — exactly like the web panel.
  assert.deepEqual(
    only.rows.filter((row) => row.kind === 'skill').map((row) => row.label),
    ['code-review', 'release-notes', 'deploy', 'skill-runner'],
  );

  const mixed = atMenuRows({
    query: 're',
    files: FILES,
    searching: false,
    searchFailed: false,
    skills: SKILLS,
    skillsFailed: false,
  });
  assert.equal(mixed.skillsOnly, false);
  assert.deepEqual(
    mixed.rows.filter((row) => row.kind === 'file').map((row) => row.path),
    ['sketch.md', 'src/release.ts'],
  );
  const group = mixed.rows.find((row) => row.kind === 'group');
  assert.ok(group, 'mixed view titles the Skills block');
  assert.match(group.label, /Skills/);
  assert.match(group.label, /共 2 个/);
  assert.deepEqual(
    mixed.rows.filter((row) => row.kind === 'skill').map((row) => row.label),
    ['release-notes', 'code-review'],
    'name-prefix hit first, then the description/name contains-match',
  );
  // The file rows come first, the Skills block after them.
  const firstSkill = mixed.rows.findIndex((row) => row.kind === 'skill');
  const lastFile = mixed.rows.findLastIndex((row) => row.kind === 'file');
  assert.ok(firstSkill > lastFile);
});

test('a 404 / failed fetch degrades to files + one readable hint', () => {
  setLang('zh');
  const mixed = atMenuRows({
    query: 're',
    files: FILES,
    searching: false,
    searchFailed: false,
    skills: [],
    skillsFailed: true,
  });
  assert.equal(mixed.rows.filter((row) => row.kind === 'file').length, 2, 'files survive');
  const hint = mixed.rows.find((row) => row.key === 'hint:skills-failed');
  assert.ok(hint, 'the panel says why skills are missing');
  assert.equal(hint.label, 'Skills 不可用（服务版本过旧或已断开）');

  const onlySkills = atMenuRows({
    query: 'skill:rel',
    files: [],
    searching: false,
    searchFailed: false,
    skills: [],
    skillsFailed: true,
  });
  assert.deepEqual(onlySkills.rows, [
    { key: 'hint:skills-failed', kind: 'hint', label: hint.label },
  ]);

  // An empty registry is readable too, never a blank panel.
  const empty = atMenuRows({
    query: 'skill:',
    files: [],
    searching: false,
    searchFailed: false,
    skills: [],
    skillsFailed: false,
  });
  assert.equal(empty.rows.length, 1);
  assert.equal(empty.rows[0].label, t('mobile.composer.skills.empty'));

  // Loading (null) answers in the Skills-only view; mixed waits silently.
  const loading = atMenuRows({
    query: 'skill:',
    files: [],
    searching: false,
    searchFailed: false,
    skills: null,
    skillsFailed: false,
  });
  assert.equal(loading.rows[0].label, t('mobile.composer.skills.loading'));
  const loadingMixed = atMenuRows({
    query: 're',
    files: FILES,
    searching: false,
    searchFailed: false,
    skills: null,
    skillsFailed: false,
  });
  assert.equal(loadingMixed.rows.filter((row) => row.kind === 'skill').length, 0);

  // No match: a readable line, not an empty list.
  const noMatch = atMenuRows({
    query: 'skill:zzz',
    files: [],
    searching: false,
    searchFailed: false,
    skills: SKILLS,
    skillsFailed: false,
  });
  assert.equal(noMatch.rows[0].label, t('mobile.composer.skills.noMatch'));
});

test('the Skills page grows by ten and says how many are left', () => {
  setLang('zh');
  const many = Array.from({ length: 25 }, (_, index) => ({
    name: `skill-${String(index).padStart(2, '0')}`,
    source: 'opencode',
  }));
  const base = {
    query: 'sk',
    files: [],
    searching: false,
    searchFailed: false,
    skills: many,
    skillsFailed: false,
  };

  const page0 = atMenuRows({ ...base, page: 0 });
  assert.equal(page0.rows.filter((row) => row.kind === 'skill').length, 10);
  assert.equal(page0.hasMore, true);
  const more = page0.rows.find((row) => row.key === 'hint:skills-more');
  assert.equal(more.label, '还有 15 个 · 继续滚动');

  const page1 = atMenuRows({ ...base, page: 1 });
  assert.equal(page1.rows.filter((row) => row.kind === 'skill').length, 20);
  assert.equal(page1.hasMore, true, 'five rows still off-screen');

  const page2 = atMenuRows({ ...base, page: 2 });
  assert.equal(page2.rows.filter((row) => row.kind === 'skill').length, 25);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.rows.some((row) => row.key === 'hint:skills-more'), false);
});

test('the new copy exists in both languages', () => {
  setLang('zh');
  assert.equal(t('mobile.composer.menu.groupSkills'), 'Skills');
  assert.equal(t('mobile.composer.skills.loading'), '加载 Skills…');
  assert.equal(t('mobile.composer.skills.empty'), '未安装 Skills');
  assert.equal(t('mobile.composer.skills.noMatch'), '没有匹配的 Skills');
  assert.equal(t('mobile.composer.skills.noDescription'), '无描述');
  assert.equal(t('mobile.composer.skills.more', { n: 3 }), '还有 3 个 · 继续滚动');
  assert.equal(t('mobile.composer.skills.total', { n: 4 }), '共 4 个');

  setLang('en');
  assert.equal(t('mobile.composer.menu.groupSkills'), 'Skills');
  assert.equal(t('mobile.composer.skills.loading'), 'Loading skills…');
  assert.equal(t('mobile.composer.skills.empty'), 'No skills installed');
  assert.equal(t('mobile.composer.skills.noMatch'), 'No matching skills');
  assert.equal(t('mobile.composer.skills.noDescription'), 'No description');
  assert.equal(t('mobile.composer.skills.more', { n: 3 }), '3 more · keep scrolling');
  assert.equal(t('mobile.composer.skills.total', { n: 4 }), '4 total');
  setLang('zh');
});
