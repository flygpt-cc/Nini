/**
 * classic-storage (adapter helpers): the single progress document.
 *
 * `nini.classic.progress` is one key, replaced atomically. A finish is applied
 * by `commitFinish`: idempotent on `idempotencyKey`, one commit, then the
 * per-game save is removed. No caller ever writes the progress in pieces.
 */
import type { FinishResult, GameRecord, Progress, SaveEnvelope, StoragePort } from '../ports/types.ts';
import { KEYS, MAX_FINISHED_KEYS } from '../ports/types.ts';
import { isSaveEnvelope } from '../ports/hostbridge.ts';

export function emptyProgress(date: string): Progress {
  return {
    revision: 0,
    games: {},
    achievements: [],
    daily: { date, completed: [] },
    finishedKeys: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function asRecord(value: unknown): GameRecord {
  const r = isRecord(value) ? value : {};
  return {
    plays: typeof r.plays === 'number' && Number.isFinite(r.plays) ? r.plays : 0,
    best: typeof r.best === 'number' && Number.isFinite(r.best) ? r.best : 0,
    cleared: r.cleared === true,
    lastPlayedAt: typeof r.lastPlayedAt === 'number' && Number.isFinite(r.lastPlayedAt) ? r.lastPlayedAt : 0,
  };
}

/** Shape-proof a stored document; anything corrupt degrades to an empty one. */
export function normalizeProgress(value: unknown, today: string): Progress {
  if (!isRecord(value)) return emptyProgress(today);
  const games: Record<string, GameRecord> = {};
  if (isRecord(value.games)) {
    for (const [id, record] of Object.entries(value.games)) games[id] = asRecord(record);
  }
  const dailyRaw = isRecord(value.daily) ? value.daily : {};
  const dailyDate = typeof dailyRaw.date === 'string' ? dailyRaw.date : today;
  const completed = dailyDate === today ? asStringArray(dailyRaw.completed) : [];
  return {
    revision: typeof value.revision === 'number' && Number.isInteger(value.revision) ? value.revision : 0,
    games,
    achievements: asStringArray(value.achievements),
    daily: { date: today, completed },
    finishedKeys: asStringArray(value.finishedKeys).slice(-MAX_FINISHED_KEYS),
  };
}

export function loadProgress(store: StoragePort, today: string): Progress {
  return normalizeProgress(store.load(KEYS.progress), today);
}

/**
 * Merge one finish into the progress document.
 * Idempotent: a repeat `idempotencyKey` returns `applied: false` and the very
 * same object, so a retried postMessage can never double-count a play.
 */
export function applyFinish(
  progress: Progress,
  result: FinishResult,
  today: string,
): { progress: Progress; applied: boolean } {
  if (progress.finishedKeys.includes(result.idempotencyKey)) {
    return { progress, applied: false };
  }
  const prev: GameRecord = progress.games[result.gameId] ?? {
    plays: 0,
    best: 0,
    cleared: false,
    lastPlayedAt: 0,
  };
  const score = typeof result.outcome.score === 'number' ? result.outcome.score : 0;
  const record: GameRecord = {
    plays: prev.plays + 1,
    best: Math.max(prev.best, score),
    cleared: prev.cleared || result.outcome.result === 'win' || result.stats?.cleared === true,
    lastPlayedAt: Math.max(prev.lastPlayedAt, result.finishedAt),
  };
  const achievements = [...progress.achievements];
  for (const id of result.stats?.achievements ?? []) {
    if (!achievements.includes(id)) achievements.push(id);
  }
  const dailyDate = result.stats?.dailyDate ?? today;
  const daily =
    dailyDate === progress.daily.date
      ? {
          date: progress.daily.date,
          completed: progress.daily.completed.includes(result.gameId)
            ? progress.daily.completed
            : [...progress.daily.completed, result.gameId],
        }
      : { date: dailyDate, completed: [result.gameId] };
  const finishedKeys = [...progress.finishedKeys, result.idempotencyKey].slice(-MAX_FINISHED_KEYS);

  return {
    progress: {
      revision: progress.revision + 1,
      games: { ...progress.games, [result.gameId]: record },
      achievements,
      daily,
      finishedKeys,
    },
    applied: true,
  };
}

/** The one transaction the shell runs on `classic.finish`. */
export function commitFinish(
  store: StoragePort,
  result: FinishResult,
  today: string,
): { progress: Progress; applied: boolean } {
  const current = loadProgress(store, today);
  const { progress, applied } = applyFinish(current, result, today);
  if (applied) store.commit(KEYS.progress, progress);
  store.remove(KEYS.save(result.gameId));
  return { progress, applied };
}

export function loadSave(store: StoragePort, gameId: string, version: number): SaveEnvelope | null {
  const raw = store.load(KEYS.save(gameId));
  if (!isSaveEnvelope(raw)) return null;
  if (raw.gameId !== gameId || raw.version !== version) return null;
  return raw;
}

export function commitSave(store: StoragePort, envelope: SaveEnvelope): void {
  store.commit(KEYS.save(envelope.gameId), envelope);
}

export function clearSave(store: StoragePort, gameId: string): void {
  store.remove(KEYS.save(gameId));
}
