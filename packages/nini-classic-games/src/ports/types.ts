/**
 * classic-ports — interfaces and transport types shared by every layer.
 *
 * This module is in the `kernel` layer (order -1): it has types only, no I/O.
 * Application code (`classic-session`) depends on these ports; only the shells
 * inject a real adapter (`classic-storage`).
 */
import type { Difficulty, Mode, Outcome } from '../kernel/types.ts';
import type { Ticker } from '../kernel/ticker.ts';

export const STORAGE_PREFIX = 'nini.classic.';

/** Every storage key the classic-100 feature is allowed to use. */
export const KEYS = {
  progress: `${STORAGE_PREFIX}progress`,
  settings: `${STORAGE_PREFIX}settings`,
  save: (gameId: string): string => `${STORAGE_PREFIX}save.${gameId}`,
} as const;

export interface StoragePort {
  /** Parsed JSON value, or `null` when absent/corrupt. */
  load(key: string): unknown | null;
  /** Whole-document replace of one key; must be atomic per key. */
  commit(key: string, value: unknown): void;
  remove(key: string): void;
  keys(): string[];
}

/** Wall-clock for display only — never enters state or a state hash. */
export interface Clock {
  now(): number;
}

/** HUD buttons the renderer asks the shell to perform. */
export interface HostCommands {
  pause(): void;
  resume(): void;
  restart(): void;
  undo(): void;
  hint(): void;
  share(): void;
  exit(): void;
}

export interface SaveEnvelope {
  gameId: string;
  /** `GameMeta.version` at save time; a mismatch drops the save. */
  version: number;
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  state: unknown;
  moveCount: number;
  ticker?: Ticker;
  savedAt: number;
}

/** What a finished game contributes beyond the outcome itself. */
export interface StatsDelta {
  /** Force-clear (some games clear without `outcome.result === 'win'`). */
  cleared?: boolean;
  /** Achievement ids unlocked by this finish. */
  achievements?: string[];
  /** Local YYYY-MM-DD this finish counted towards the daily challenge. */
  dailyDate?: string;
}

export interface FinishResult {
  gameId: string;
  outcome: Outcome;
  moveCount: number;
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  /** `finishKey({gameId, seed, moveCount, outcome})` — a repeat finish is ignored. */
  idempotencyKey: string;
  finishedAt: number;
  stats?: StatsDelta;
}

export interface GameRecord {
  plays: number;
  best: number;
  cleared: boolean;
  lastPlayedAt: number;
}

export interface DailyProgress {
  /** Local YYYY-MM-DD the challenge belongs to. */
  date: string;
  /** Game ids finished today. */
  completed: string[];
}

/** `nini.classic.progress` — one document, one atomic key. */
export interface Progress {
  revision: number;
  games: Record<string, GameRecord>;
  achievements: string[];
  daily: DailyProgress;
  /** Idempotency keys already applied (bounded, newest last). */
  finishedKeys: string[];
}

export const MAX_FINISHED_KEYS = 200;
