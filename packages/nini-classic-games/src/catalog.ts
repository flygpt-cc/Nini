/**
 * classic-catalog — aggregates the `GameMeta` of every registered `GameSpec`
 * (single source of truth = the spec itself; no hand-maintained list).
 *
 * The 100-game plan has fixed per-family quotas; an incomplete catalog (M1)
 * is honest about `N/100` and validated against the quota ceiling.
 */
import type { AnyGameSpec, Family, GameMeta } from './kernel/types.ts';
import { dailySeed } from './kernel/hash.ts';
import { createRng, shuffle } from './kernel/rng.ts';

export const FAMILY_ORDER: readonly Family[] = ['board', 'cards', 'puzzle', 'arcade', 'word', 'casual'];

export const FAMILY_QUOTAS: Readonly<Record<Family, number>> = {
  board: 18,
  cards: 16,
  puzzle: 26,
  arcade: 24,
  word: 8,
  casual: 8,
};

export const FAMILY_TITLES_ZH: Readonly<Record<Family, string>> = {
  board: '棋类',
  cards: '牌类',
  puzzle: '益智',
  arcade: '街机',
  word: '文字',
  casual: '休闲',
};

export const CATALOG_TOTAL = 100;
export const DAILY_COUNT = 3;

export type CatalogEntry = GameMeta;

export interface CatalogProblem {
  code: string;
  message: string;
}

export function validateCatalog(
  games: readonly AnyGameSpec[],
  opts: { requireComplete?: boolean } = {},
): CatalogProblem[] {
  const problems: CatalogProblem[] = [];
  const ids = new Set<string>();
  const slugs = new Set<string>();
  const counts: Record<string, number> = {};
  for (const spec of games ?? []) {
    const m = spec?.meta;
    if (!m) {
      problems.push({ code: 'no-meta', message: 'spec has no meta' });
      continue;
    }
    if (typeof m.id !== 'string' || m.id.length === 0) problems.push({ code: 'bad-id', message: 'empty id' });
    if (ids.has(m.id)) problems.push({ code: 'duplicate-id', message: `duplicate id ${m.id}` });
    ids.add(m.id);
    if (typeof m.slug !== 'string' || m.slug.length === 0) problems.push({ code: 'bad-slug', message: `${m.id}: empty slug` });
    if (slugs.has(m.slug)) problems.push({ code: 'duplicate-slug', message: `duplicate slug ${m.slug}` });
    slugs.add(m.slug);
    if (!FAMILY_ORDER.includes(m.family)) problems.push({ code: 'bad-family', message: `${m.id}: unknown family ${String(m.family)}` });
    if (m.players !== 1 && m.players !== 2) problems.push({ code: 'bad-players', message: `${m.id}: players must be 1 or 2` });
    if (!Array.isArray(m.modes) || m.modes.length === 0) problems.push({ code: 'no-modes', message: `${m.id}: no modes` });
    if (!(m.difficulty === 1 || m.difficulty === 2 || m.difficulty === 3)) problems.push({ code: 'bad-difficulty', message: `${m.id}: difficulty must be 1..3` });
    if (!Number.isInteger(m.version) || m.version < 1) problems.push({ code: 'bad-version', message: `${m.id}: version must be >= 1` });
    if (!Number.isFinite(m.durationMin) || m.durationMin <= 0) problems.push({ code: 'bad-duration', message: `${m.id}: durationMin must be > 0` });
    if (typeof m.titleZh !== 'string' || m.titleZh.length === 0) problems.push({ code: 'bad-title', message: `${m.id}: empty titleZh` });
    if (typeof m.titleEn !== 'string' || m.titleEn.length === 0) problems.push({ code: 'bad-title-en', message: `${m.id}: empty titleEn` });
    if (typeof m.icon !== 'string' || m.icon.length === 0) problems.push({ code: 'bad-icon', message: `${m.id}: empty icon` });
    counts[m.family] = (counts[m.family] ?? 0) + 1;
  }
  for (const family of FAMILY_ORDER) {
    const n = counts[family] ?? 0;
    if (n > FAMILY_QUOTAS[family]) {
      problems.push({ code: 'quota-exceeded', message: `${family}: ${n} > quota ${FAMILY_QUOTAS[family]}` });
    }
    if (opts.requireComplete && n !== FAMILY_QUOTAS[family]) {
      problems.push({ code: 'quota-mismatch', message: `${family}: ${n} != quota ${FAMILY_QUOTAS[family]}` });
    }
  }
  if (opts.requireComplete && games.length !== CATALOG_TOTAL) {
    problems.push({ code: 'total-mismatch', message: `${games.length} != ${CATALOG_TOTAL}` });
  }
  return problems;
}

export function buildCatalog(
  games: readonly AnyGameSpec[],
  opts: { requireComplete?: boolean } = {},
): CatalogEntry[] {
  const problems = validateCatalog(games, opts);
  if (problems.length > 0) {
    throw new Error(`classic catalog invalid: ${problems.map((p) => p.message).join('; ')}`);
  }
  const order = new Map<string, number>(FAMILY_ORDER.map((f, i) => [f, i]));
  return games
    .map((spec) => spec.meta)
    .slice()
    .sort((a, b) => {
      const byFamily = (order.get(a.family) ?? 0) - (order.get(b.family) ?? 0);
      if (byFamily !== 0) return byFamily;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/** The 3 games of a day: same date -> same 3 games, on every device. */
export function dailyGames(
  date: string,
  catalog: readonly CatalogEntry[],
  count = DAILY_COUNT,
): CatalogEntry[] {
  const pool = [...catalog].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rng = createRng(dailySeed(date, 'classic-daily'));
  return shuffle(pool, rng).slice(0, Math.min(count, pool.length));
}

/** How many games of the 100 are live — the honest "N/100" the home shows. */
export function catalogSummary(catalog: readonly CatalogEntry[]): {
  live: number;
  total: number;
  byFamily: Record<Family, number>;
} {
  const byFamily = Object.fromEntries(FAMILY_ORDER.map((f) => [f, 0])) as Record<Family, number>;
  for (const entry of catalog) byFamily[entry.family] = (byFamily[entry.family] ?? 0) + 1;
  return { live: catalog.length, total: CATALOG_TOTAL, byFamily };
}
