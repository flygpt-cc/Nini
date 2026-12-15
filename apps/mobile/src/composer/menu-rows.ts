/**
 * `@` / `/` menu rows — the pure half of the mobile completion sheet.
 *
 * The web composer builds `MenuSection[]` inline (`Composer.tsx`); the mobile
 * sheet is a single flat list, so the same semantics are expressed here as one
 * row array plus a little metadata (`hasMore`). Keeping it dependency-free
 * (only `t()` and the skills module) means the node test pins the merge rules
 * without a device:
 *
 *  - `@` plain query → file rows first, then the Skills group;
 *  - `@sk` / `@skill:xxx` → Skills only (no file row at all);
 *  - skills fetch failed (older daemon / 404) → files stay, plus one readable
 *    "unavailable" hint (never a silent blank);
 *  - empty registry / no match → a readable hint in the same panel;
 *  - one page of skills at a time (`SKILL_PAGE`), with a "more" footer row.
 */

import { MESSAGES, t, translate, type Lang } from '../i18n';
import {
  SKILL_PAGE,
  pageSkills,
  rankSkills,
  skillDetail,
  skillQuery,
  skillSourceLabel,
  type SkillHit,
} from './skills';

/** One row of the sheet. Group headers are not selectable. */
export interface ComposerRow {
  key: string;
  kind: 'command' | 'file' | 'skill' | 'hint' | 'group';
  label: string;
  detail?: string;
  icon?: string;
  commandId?: string;
  path?: string;
  pathKind?: 'file' | 'dir';
  /** `kind: 'skill'` — normalised source label (`project` / `nini` / remote id). */
  source?: string;
  /** `kind: 'skill'` carries the hit, so a pick can insert its name. */
  skill?: SkillHit;
}

/** `GET /api/files/search` row (only the fields the sheet paints). */
export interface FileHitLike {
  path: string;
  kind: 'file' | 'dir';
}

/** Small, monochrome glyph per file type — no emoji, same as the web. */
export function fileGlyph(hit: FileHitLike): string {
  if (hit.kind === 'dir') return '▤';
  const name = hit.path.split('/').pop() ?? hit.path;
  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() : '';
  if (
    ['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'rb', 'c', 'cpp', 'sh'].includes(ext ?? '')
  )
    return '‹›';
  if (['md', 'mdx', 'txt'].includes(ext ?? '')) return '¶';
  if (ext === 'json' || ext === 'yaml' || ext === 'yml' || ext === 'toml') return '{}';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext ?? '')) return '▧';
  return '·';
}

export interface AtMenuInput {
  /** Text after `@` (`skill:rel`, `sk`, `src/co`, …). */
  query: string;
  /** File hits from `GET /api/files/search`. */
  files: readonly FileHitLike[];
  searching: boolean;
  searchFailed: boolean;
  /** `null` = the one-shot fetch has not answered yet. */
  skills: readonly SkillHit[] | null;
  skillsFailed: boolean;
  /** Pages appended so far (0 = first page). Reset on every query change. */
  page?: number;
  /**
   * T1000 — explicit copy language (the screen's subscribed `useLang()` value).
   * Omitted keeps the module-global `t()` behaviour for existing callers; when
   * present, `translate(..., lang, …)` makes the memo's `lang` dependency real.
   */
  lang?: Lang;
}

export interface AtMenuResult {
  rows: ComposerRow[];
  /** `@sk` / `@skill:` — the panel is Skills alone. */
  skillsOnly: boolean;
  /** More ranked skills exist beyond the rows painted. */
  hasMore: boolean;
  remaining: number;
  total: number;
}

/**
 * Build the flat row list for the `@` panel.
 *
 * Scroll-append: `page` is how many pages have been requested; rows are the
 * ranked list sliced to `offset + items.length`, so appending never reshuffles
 * what is already on screen (web parity).
 */
export function atMenuRows(input: AtMenuInput): AtMenuResult {
  const copyLang = input.lang;
  const tr = (key: string, params?: Record<string, string | number>): string =>
    copyLang === undefined ? t(key, params) : translate(MESSAGES, copyLang, key, params);
  const mode = skillQuery(input.query);
  const query = input.query.trim();
  const page = Math.max(0, Math.floor(input.page ?? 0));

  const fileRows: ComposerRow[] = (() => {
    if (query.length === 0) {
      return [{ key: 'hint:type', kind: 'hint', label: tr('mobile.composer.menu.filesHint') }];
    }
    if (input.searching) {
      return [{ key: 'hint:loading', kind: 'hint', label: tr('mobile.composer.menu.searching') }];
    }
    if (input.searchFailed) {
      return [{ key: 'hint:error', kind: 'hint', label: tr('mobile.composer.menu.searchFailed') }];
    }
    if (input.files.length === 0) {
      return [{ key: 'hint:none', kind: 'hint', label: tr('mobile.composer.menu.noFiles') }];
    }
    return input.files.map((hit) => ({
      key: `file:${hit.path}`,
      kind: 'file' as const,
      label: hit.path,
      icon: fileGlyph(hit),
      detail: hit.kind === 'dir' ? tr('mobile.composer.menu.dirTag') : undefined,
      path: hit.path,
      pathKind: hit.kind,
    }));
  })();

  // Skills: failed fetch answers with one readable line. In the mixed view the
  // file group already answers, but a silent empty is worse than a hint, so the
  // hint is added after the files instead of replacing them.
  const failureHint = (): ComposerRow[] => [
    { key: 'hint:skills-failed', kind: 'hint', label: tr('mobile.composer.skills.unavailable') },
  ];

  const ranked =
    input.skills === null || input.skillsFailed ? [] : rankSkills(input.skills, mode.needle);
  const paged = pageSkills(ranked, page, SKILL_PAGE);
  const shown = ranked.slice(0, paged.offset + paged.items.length);

  const skillRows: ComposerRow[] = (() => {
    if (input.skillsFailed) return failureHint();
    if (input.skills === null) {
      return mode.skillsOnly
        ? [{ key: 'hint:skills-loading', kind: 'hint', label: tr('mobile.composer.skills.loading') }]
        : [];
    }
    if (input.skills.length === 0) {
      return [{ key: 'hint:skills-empty', kind: 'hint', label: tr('mobile.composer.skills.empty') }];
    }
    if (shown.length === 0) {
      return mode.skillsOnly
        ? [{ key: 'hint:skills-none', kind: 'hint', label: tr('mobile.composer.skills.noMatch') }]
        : [];
    }
    const rows: ComposerRow[] = shown.map((skill) => ({
      key: `skill:${skill.name}`,
      kind: 'skill' as const,
      label: skill.name,
      icon: '◆',
      detail: skillDetail(skill, tr('mobile.composer.skills.noDescription')),
      source: skillSourceLabel(skill.source),
      skill,
    }));
    if (paged.hasMore) {
      rows.push({
        key: 'hint:skills-more',
        kind: 'hint',
        label: tr('mobile.composer.skills.more', { n: paged.remaining }),
      });
    }
    return rows;
  })();

  const rows: ComposerRow[] = [];
  if (!mode.skillsOnly) rows.push(...fileRows);
  // A titled group makes the second kind of row obvious; a pure Skills panel
  // says so in the sheet caption instead (no duplicate header).
  const hasSkillRows = skillRows.some((row) => row.kind === 'skill');
  if (!mode.skillsOnly && hasSkillRows) {
    rows.push({
      key: 'group:skills',
      kind: 'group',
      label: `${tr('mobile.composer.menu.groupSkills')} · ${tr('mobile.composer.skills.total', { n: paged.total })}`,
    });
  }
  rows.push(...skillRows);

  return {
    rows,
    skillsOnly: mode.skillsOnly,
    hasMore: paged.hasMore,
    remaining: paged.remaining,
    total: paged.total,
  };
}
