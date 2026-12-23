/**
 * C100-010 — classic web shell host logic.
 *
 * Pure TypeScript (no React, no DOM globals at import time) so the Node test
 * (`scripts/classic-web-shell.test.mjs`) can pin it: URL construction, the
 * `classic.hostbridge/1` trust check + message handling, and the progress
 * projections the game centre renders (x/100 ring, card state, resume target,
 * today's challenge, family sections, search).
 *
 * The host is the **only writer** of `nini.classic.*` on the web: a save from
 * the iframe is committed through `StoragePort`, a finish through
 * `commitFinish` (idempotent on `idempotencyKey`), and the SPA itself never
 * writes storage. Protocol: `packages/nini-classic-games/src/ports/hostbridge.ts`.
 */
import {
  CATALOG,
  CATALOG_TOTAL,
  DAILY_COUNT,
  FAMILY_ORDER,
  FAMILY_TITLES_ZH,
  HOSTBRIDGE_PROTOCOL,
  catalogSummary,
  commitFinish,
  commitSave,
  createLocalStorageAdapter,
  createMemoryStore,
  dailyGames,
  isAllowedOrigin,
  loadProgress,
  loadSave,
  parseGameMessage,
  type CatalogEntry,
  type CommandMessage,
  type Difficulty,
  type Family,
  type FinishResult,
  type GameMeta,
  type HostCommandName,
  type LaunchMessage,
  type Mode,
  type Progress,
  type SaveEnvelope,
  type StoragePort,
  type SyncStorageBackend,
} from '@nini/classic-games';

export const CLASSIC_BASE_DEFAULT = '/games/classic/index.html';

/** Trimmed non-empty override, else the deployed same-origin path. */
export function classicBase(value?: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : CLASSIC_BASE_DEFAULT;
}

export interface ClassicPlayUrlParams {
  gameId: string;
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
}

/**
 * The SPA reads `?game=&seed=&mode=&difficulty=` on boot, so a relative base
 * stays relative and an absolute base stays absolute (an existing query is kept).
 */
export function buildClassicUrl(base: string, params: ClassicPlayUrlParams): string {
  const query = new URLSearchParams({
    game: params.gameId,
    seed: String(params.seed >>> 0),
    mode: params.mode,
    difficulty: String(params.difficulty),
  });
  const hashAt = base.indexOf('#');
  const hash = hashAt >= 0 ? base.slice(hashAt) : '';
  const withoutHash = hashAt >= 0 ? base.slice(0, hashAt) : base;
  const joiner = withoutHash.includes('?') ? '&' : '?';
  return `${withoutHash}${joiner}${query.toString()}${hash}`;
}

/** `classic.launch` (host -> SPA): overrides the URL params and may resume a save. */
export function buildLaunchMessage(
  params: ClassicPlayUrlParams,
  resume: SaveEnvelope | null = null,
): LaunchMessage {
  const message: LaunchMessage = {
    protocol: HOSTBRIDGE_PROTOCOL,
    type: 'launch',
    gameId: params.gameId,
    seed: params.seed >>> 0,
    mode: params.mode,
    difficulty: params.difficulty,
  };
  if (resume) message.resume = resume;
  return message;
}

/** `classic.command` (host -> SPA), e.g. the player's outer 退出 / 重开 buttons. */
export function buildHostCommand(command: HostCommandName): CommandMessage {
  return { protocol: HOSTBRIDGE_PROTOCOL, type: 'command', command };
}

/**
 * The browser backend (`window.localStorage`), or `null` when it is missing or
 * blocked (SSR, private mode). Never throws.
 */
export function browserClassicBackend(): SyncStorageBackend | null {
  try {
    const candidate = (globalThis as { localStorage?: SyncStorageBackend }).localStorage;
    if (!candidate) return null;
    // Touch it once: Safari throws on the first write in private mode, and a
    // broken storage is better replaced by memory than failing at finish time.
    const probe = '__nini_classic_probe__';
    candidate.setItem(probe, '1');
    candidate.removeItem(probe);
    return candidate;
  } catch {
    return null;
  }
}

/** The web store: localStorage when usable, an in-memory store otherwise. */
export function createClassicStore(backend: SyncStorageBackend | null = browserClassicBackend()): StoragePort {
  return backend ? createLocalStorageAdapter(backend) : createMemoryStore();
}

// ------------------------------------------------------------------ host events

export interface ClassicHostContext {
  store: StoragePort;
  /** Local `YYYY-MM-DD`; the daily challenge is per-day. */
  today: string;
  /** The game the iframe was launched with — every message must be about it. */
  gameId: string;
}

export type ClassicHostEvent =
  | { kind: 'hello'; gameId: string; version: number }
  | { kind: 'save'; envelope: SaveEnvelope }
  | { kind: 'finish'; result: FinishResult; progress: Progress; applied: boolean }
  | { kind: 'exit' }
  | { kind: 'rejected'; reason: 'origin' | 'schema' | 'game' };

/**
 * One iframe -> host message, after the same two checks the SPA applies on the
 * way in: origin must be on the allow-list, then `parseGameMessage` validates
 * the schema (fail-closed, returns null on anything unknown). The effect is
 * returned instead of performed, so the caller decides what re-renders.
 */
export function handleClassicGameMessage(
  raw: unknown,
  origin: string,
  allowedOrigins: readonly string[],
  ctx: ClassicHostContext,
): ClassicHostEvent {
  if (!isAllowedOrigin(origin, allowedOrigins)) return { kind: 'rejected', reason: 'origin' };
  const message = parseGameMessage(raw, origin, allowedOrigins);
  if (!message) return { kind: 'rejected', reason: 'schema' };
  switch (message.type) {
    case 'hello':
      if (message.gameId !== ctx.gameId) return { kind: 'rejected', reason: 'game' };
      return { kind: 'hello', gameId: message.gameId, version: message.version };
    case 'save':
      if (message.envelope.gameId !== ctx.gameId) return { kind: 'rejected', reason: 'game' };
      commitSave(ctx.store, message.envelope);
      return { kind: 'save', envelope: message.envelope };
    case 'finish': {
      if (message.result.gameId !== ctx.gameId) return { kind: 'rejected', reason: 'game' };
      const { progress, applied } = commitFinish(ctx.store, message.result, ctx.today);
      return { kind: 'finish', result: message.result, progress, applied };
    }
    case 'exit':
      return { kind: 'exit' };
    default:
      return { kind: 'rejected', reason: 'schema' };
  }
}

// -------------------------------------------------------------- projections

export type GameCardState = 'new' | 'saved' | 'cleared' | 'played';

export interface GameCardStatus {
  state: GameCardState;
  best: number;
  plays: number;
  hasSave: boolean;
}

/**
 * The four card states the grid shows: 有存档 (a resumable save) beats
 * 已通关 beats 玩过 beats 未玩. `best` is the stored high score (0 = none).
 */
export function gameCardStatus(progress: Progress, gameId: string, save: SaveEnvelope | null): GameCardStatus {
  const record = progress.games[gameId];
  const plays = record?.plays ?? 0;
  const best = record?.best ?? 0;
  const cleared = record?.cleared === true;
  const state: GameCardState = save
    ? 'saved'
    : cleared
      ? 'cleared'
      : plays > 0
        ? 'played'
        : 'new';
  return { state, best, plays, hasSave: save !== null };
}

export interface ProgressRing {
  cleared: number;
  played: number;
  live: number;
  total: number;
}

/** x/100 ring: counted over the live catalog only, total stays the honest 100. */
export function progressRing(progress: Progress, catalog: readonly CatalogEntry[] = CATALOG): ProgressRing {
  let cleared = 0;
  let played = 0;
  for (const entry of catalog) {
    const record = progress.games[entry.id];
    if (!record) continue;
    if (record.plays > 0) played += 1;
    if (record.cleared) cleared += 1;
  }
  const summary = catalogSummary(catalog);
  return { cleared, played, live: summary.live, total: summary.total || CATALOG_TOTAL };
}

export interface ResumeTarget {
  entry: CatalogEntry;
  save: SaveEnvelope;
}

/** 「继续上一局」: the newest save whose game is in the catalog and still current. */
export function resumeTarget(store: StoragePort, catalog: readonly CatalogEntry[] = CATALOG): ResumeTarget | null {
  let best: ResumeTarget | null = null;
  for (const entry of catalog) {
    const save = loadSave(store, entry.id, entry.version);
    if (!save) continue;
    if (!best || save.savedAt > best.save.savedAt) best = { entry, save };
  }
  return best;
}

export interface DailyChallenge {
  date: string;
  entries: CatalogEntry[];
  /** Ids finished for *this* date's challenge (a new day starts empty). */
  completed: string[];
  /** How many of today's 3 are done (0..3). */
  done: number;
}

export function dailyChallenge(
  date: string,
  progress: Progress,
  catalog: readonly CatalogEntry[] = CATALOG,
): DailyChallenge {
  const entries = dailyGames(date, catalog, DAILY_COUNT);
  const completed = progress.daily.date === date ? [...progress.daily.completed] : [];
  const done = entries.filter((entry) => completed.includes(entry.id)).length;
  return { date, entries, completed, done };
}

export interface FamilySection {
  family: Family;
  title: string;
  entries: CatalogEntry[];
}

/** The 6 horizontal-scroll family rows, in `FAMILY_ORDER`, empty rows dropped. */
export function familySections(catalog: readonly CatalogEntry[] = CATALOG): FamilySection[] {
  const out: FamilySection[] = [];
  for (const family of FAMILY_ORDER) {
    const entries = catalog.filter((entry) => entry.family === family);
    if (entries.length === 0) continue;
    out.push({ family, title: FAMILY_TITLES_ZH[family], entries });
  }
  return out;
}

/** Search box: case-insensitive substring on id / slug / zh title / en title. */
export function filterCatalog(catalog: readonly CatalogEntry[], query: string): CatalogEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...catalog];
  return catalog.filter((entry) =>
    [entry.id, entry.slug, entry.titleZh, entry.titleEn].some((text) => text.toLowerCase().includes(needle)),
  );
}

/** Which save to pass to the SPA for a game: the stored one, or null. */
export function saveFor(store: StoragePort, entry: GameMeta): SaveEnvelope | null {
  return loadSave(store, entry.id, entry.version);
}

/** The progress document as the game centre reads it (normalised, empty on corrupt). */
export function readProgress(store: StoragePort, today: string): Progress {
  return loadProgress(store, today);
}

/**
 * The slice of an NGE visual card the game centre renders. Declared here (not
 * imported from `apps/mobile`) so the classic components stay free of the
 * mobile entertainment tree, which is scheduled for removal in C100-012; a
 * real `VisualGameCard` is assignable to it.
 */
export interface ClassicVisualCard {
  id: string;
  packId: string;
  title: string;
  gameFormat: string;
}

/**
 * Local `YYYY-MM-DD` (the daily challenge key). Deliberately local time, not
 * `toISOString()`: today's challenge rolls over at *your* midnight, same as the
 * mobile shell and the SPA's own `dailyDate`.
 */
export function localDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
