/**
 * One save = the engine's `state` + the pack identity it belongs to.
 *
 * §3.4/§8.2: a run is self-contained — `pack_hash + seed + vars + turn` is
 * enough to come back to it. So the save stores `snapshotState(state)` verbatim
 * (the engine's own canonical JSON), never a hand-rolled copy of the variables.
 *
 * The version check happens **before** `restoreState` and produces a readable
 * reason, because the engine's own error ("snapshot belongs to a different
 * pack") is not something to show a player. A bumped `pack.version` is the
 * normal case after an app update: the run says 「存档版本过旧」 and offers a
 * fresh start instead of crashing.
 *
 * Playback-only extras (`narration`, `calls`, `usage`) are recorded next to the
 * state so a resumed run reopens with its transcript and its receipts.
 */

import { restoreState, snapshotState } from '@nini/game-runtime';
import type { GamePack, GameState, RunLog } from '@nini/game-runtime';
import type { Usage } from './cost';

export const SAVE_FORMAT = 'nini.game.save/1';

export interface GameSave {
  format: typeof SAVE_FORMAT;
  savedAt: string;
  packId: string;
  packVersion: number;
  packHash: string;
  title: string;
  /** `snapshotState(state)` — canonical JSON, the engine's own shape. */
  state: string;
  narration: string[];
  calls: number;
  usage: Usage | null;
  ended: boolean;
  outcome: string | null;
  /** T783: seed + verified hash-chain log + labels so a run can be replayed. */
  seed?: number;
  replay?: RunLog | null;
  labels?: string[];
}

export interface SaveExtras {
  narration?: string[];
  calls?: number;
  usage?: Usage | null;
  now?: string;
  seed?: number;
  replay?: RunLog | null;
  labels?: string[];
}

export type SaveFailure = 'missing' | 'corrupt' | 'stale-version' | 'different-pack';

export type SaveResult =
  | { ok: true; save: GameSave; state: GameState }
  | { ok: false; reason: SaveFailure; messageKey: string };

export const SAVE_MESSAGE_KEYS: Record<SaveFailure, string> = {
  missing: 'entertainment.save.missing',
  corrupt: 'entertainment.save.corrupt',
  'stale-version': 'entertainment.save.stale',
  'different-pack': 'entertainment.save.different',
};

export function buildSave(pack: GamePack, state: GameState, extras: SaveExtras = {}): GameSave {
  return {
    format: SAVE_FORMAT,
    savedAt: extras.now ?? '',
    packId: pack.id,
    packVersion: pack.version,
    packHash: state.packHash,
    title: pack.title,
    state: snapshotState(state),
    narration: extras.narration ? [...extras.narration] : [],
    calls: extras.calls ?? 0,
    usage: extras.usage ?? null,
    ended: state.ended,
    outcome: state.outcome,
    ...(extras.seed === undefined ? {} : { seed: extras.seed }),
    ...(extras.replay === undefined ? {} : { replay: extras.replay }),
    ...(extras.labels === undefined ? {} : { labels: [...extras.labels] }),
  };
}

/**
 * Parse + restore. Never throws: every failure becomes a reason and the i18n
 * key that explains it.
 */
export function loadSave(raw: unknown, pack: GamePack): SaveResult {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: false, reason: 'missing', messageKey: SAVE_MESSAGE_KEYS.missing };
  }
  let record: unknown = raw;
  if (typeof raw === 'string') {
    try {
      record = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'corrupt', messageKey: SAVE_MESSAGE_KEYS.corrupt };
    }
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return { ok: false, reason: 'corrupt', messageKey: SAVE_MESSAGE_KEYS.corrupt };
  }
  const save = record as Partial<GameSave>;
  if (save.format !== SAVE_FORMAT || typeof save.state !== 'string') {
    return { ok: false, reason: 'corrupt', messageKey: SAVE_MESSAGE_KEYS.corrupt };
  }
  if (save.packId !== pack.id) {
    return { ok: false, reason: 'different-pack', messageKey: SAVE_MESSAGE_KEYS['different-pack'] };
  }
  if (save.packVersion !== pack.version) {
    return { ok: false, reason: 'stale-version', messageKey: SAVE_MESSAGE_KEYS['stale-version'] };
  }
  try {
    const state = restoreState(pack, save.state);
    return { ok: true, save: save as GameSave, state };
  } catch {
    return { ok: false, reason: 'corrupt', messageKey: SAVE_MESSAGE_KEYS.corrupt };
  }
}

/** True when the save is worth offering as 「继续上一局」. */
export function isResumable(save: GameSave | null): boolean {
  return save !== null && save.ended === false;
}
