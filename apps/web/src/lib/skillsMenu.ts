/**
 * `@` menu — the Skills half.
 *
 * The composer's `@` panel used to be files only (`GET /api/files/search`).
 * Since N75 the daemon also serves `GET /api/skills` and the wire protocol
 * understands `@skill:<name>` (the service appends the skill body to *this*
 * turn's system prompt, 4 KiB cap — see `nini_core/skills.py`). This module is
 * the pure, DOM-free half of that menu so the node test can pin it:
 *
 *  - `skillQuery()`   — when the panel is "skills only" (`@sk`, `@skill:rel`);
 *  - `normalizeSkills()` — tolerant parse of the endpoint body;
 *  - `matchSkills()`  — filter + rank + the 8-row cap;
 *  - `skillInsertion()` — the exact text a pick inserts (`@skill:name `).
 *
 * Ranking mirrors the TUI picker (`tui/app.py::_match_skills`) so both
 * surfaces answer `@sk` the same way: name-prefix hits first, then Nini's own
 * skills (`source: "nini"`, i.e. `<NINI_HOME>/skills`), then opencode imports,
 * and finally the name itself so the order never flickers between scans.
 *
 * `@sk` is a *mode*, not a query. Typing exactly a prefix of `skill:` switches
 * the panel to Skills alone — otherwise the file index would bury the list
 * under `sketch.md`, `skeleton/`…  Anything longer (`@ske`) is a normal mixed
 * query again, so file completion for real paths keeps working.
 */

/** At most eight rendered skill rows: a picker, not a page (TUI parity). */
export const SKILL_LIMIT = 8;

/** Longest description rendered on one line before an ellipsis. */
export const SKILL_DETAIL_MAX = 80;

/** One row of `GET /api/skills` (`{"items": [...]}`). */
export interface SkillHit {
  name: string;
  description?: string;
  /** `"nini"` (`<NINI_HOME>/skills`) or `"opencode"` (imported). */
  source?: string;
  path?: string;
  triggers?: readonly string[];
}

/** `@sk` / `@skill:` mean "skills alone, no file rows". */
export interface SkillQuery {
  skillsOnly: boolean;
  /** What skill names / descriptions / triggers are filtered by. */
  needle: string;
}

const SKILL_PREFIX = 'skill:';

/**
 * Classify the text after `@`.
 *
 * - `skill:` / `skill:rel` → skills only, needle `rel`;
 * - `s`, `sk`, `ski`, `skil`, `skill` → skills only, no needle (a prefix of
 *   `skill:`, so the user is on their way to the explicit form);
 * - everything else (including `@ske`, `@re`) → a normal mixed query.
 */
export function skillQuery(query: string): SkillQuery {
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(SKILL_PREFIX)) {
    return { skillsOnly: true, needle: trimmed.slice(SKILL_PREFIX.length).trim() };
  }
  // `s` alone stays mixed on purpose: `@s` is how everyone starts searching
  // files, and hijacking it would hide the whole index behind one keystroke.
  if (lower.length >= 2 && SKILL_PREFIX.startsWith(lower)) {
    return { skillsOnly: true, needle: '' };
  }
  return { skillsOnly: false, needle: trimmed };
}

/**
 * Parse the endpoint body into rows. Nameless / malformed entries are dropped
 * instead of crashing the panel, and a duplicate name keeps the first row
 * (the service already merges `.nini` over opencode; this is belt-and-braces
 * so React keys stay unique).
 */
export function normalizeSkills(input: unknown): SkillHit[] {
  const raw = Array.isArray(input) ? input : [];
  const seen = new Set<string>();
  const out: SkillHit[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const triggers = Array.isArray(record.triggers)
      ? record.triggers.filter((value): value is string => typeof value === 'string')
      : [];
    out.push({
      name,
      description: typeof record.description === 'string' ? record.description : '',
      source: typeof record.source === 'string' ? record.source : '',
      path: typeof record.path === 'string' ? record.path : undefined,
      triggers,
    });
  }
  return out;
}

/** `nini` (`.nini/skills`) sorts before opencode imports and unknowns. */
function sourceRank(skill: SkillHit): number {
  return skill.source === 'nini' ? 0 : 1;
}

/**
 * Skills that survive `needle`, ranked and capped.
 *
 * A row matches when the name starts with the needle (rank 0) or when the
 * needle appears anywhere in `name description triggers` (rank 1). Ties break
 * on source, then on the lowercased name — a stable order while typing.
 */
export function matchSkills(
  skills: readonly SkillHit[],
  needle: string,
  limit: number = SKILL_LIMIT,
): SkillHit[] {
  const query = needle.trim().toLowerCase();
  const ranked: Array<{ rank: [number, number, string]; skill: SkillHit }> = [];
  for (const skill of skills) {
    const name = (skill.name ?? '').trim();
    if (!name) continue;
    const prefix = query.length > 0 && name.toLowerCase().startsWith(query);
    if (query && !prefix) {
      const haystack = [name, skill.description ?? '', ...(skill.triggers ?? [])]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    ranked.push({ rank: [prefix ? 0 : 1, sourceRank(skill), name.toLowerCase()], skill });
  }
  ranked.sort(
    (a, b) =>
      a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2].localeCompare(b.rank[2]),
  );
  return ranked.slice(0, Math.max(0, limit)).map((entry) => entry.skill);
}

/**
 * The insertion for a picked skill: `@skill:<name>` plus a trailing space.
 *
 * The space is load-bearing — `findTrigger()` stops at whitespace, so the menu
 * stays closed while the user keeps typing (same rule as a picked file).
 */
export function skillInsertion(name: string): string {
  return `@skill:${name.trim()} `;
}

/**
 * The single description line under a skill name, or `placeholder` when the
 * frontmatter had neither a description nor a body line to borrow.
 */
export function skillDetail(
  skill: SkillHit,
  placeholder: string,
  max: number = SKILL_DETAIL_MAX,
): string {
  const text = (skill.description ?? '').replace(/\s+/g, ' ').trim() || placeholder;
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export { SKILL_PREFIX };
