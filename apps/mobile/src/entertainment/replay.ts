/**
 * Replay records and hash-chain verification (T783) — reuse T770's chain.
 *
 * A finished run keeps its `RunLog` (`hash_n = sha256(prev_hash +
 * canonical(turn_n))`) next to the pack snapshot. Verification first recomputes
 * the chain, then re-executes the recorded inputs through the engine (model
 * answers are embedded in the input, so the model is never called again). Any
 * edit breaks the chain and is shown as 「回放已损坏」.
 */

import {
  hashTurnPayload,
  packHash,
  stateHash,
  verifyRunLog,
  createRunLog,
} from '@nini/game-runtime';
import type {
  GamePack,
  GameState,
  RunLog,
  StepInput,
  StepResult,
  TurnRecord,
  VerifyResult,
} from '@nini/game-runtime';
import type { Usage } from './cost';

export const REPLAY_FORMAT = 'nini.game.replay/1';

export interface ReplayEntry {
  format: typeof REPLAY_FORMAT;
  id: string;
  packId: string;
  packVersion: number;
  packHash: string;
  title: string;
  outcome: string | null;
  outcomeTitle: string | null;
  endedAt: string;
  turns: number;
  calls: number;
  usage: Usage | null;
  labels: string[];
  /** Full pack snapshot so a daily/generated pack still replays after updates. */
  pack: GamePack;
  log: RunLog;
}

export interface ReplaySummary {
  id: string;
  packId: string;
  title: string;
  outcome: string | null;
  outcomeTitle: string | null;
  endedAt: string;
  turns: number;
}

export interface ReplayTurnView {
  index: number;
  label: string;
  narration: string[];
}

export type ReplayFailure = 'missing' | 'corrupt' | 'tampered';

export const REPLAY_MESSAGE_KEYS: Record<ReplayFailure, string> = {
  missing: 'entertainment.replay.missing',
  corrupt: 'entertainment.replay.corrupt',
  tampered: 'entertainment.replay.corrupt',
};

export type ReplayCheck =
  | { ok: true; finalState: GameState | undefined; timeline: ReplayTurnView[] }
  | { ok: false; reason: ReplayFailure; messageKey: string; brokenAt: number | null };

export function startReplayLog(pack: GamePack, seed: number): RunLog {
  return createRunLog(pack, { seed }).log;
}

/** Append one consumed turn using the exact formula of `playTurn`. */
export function appendReplayTurn(
  pack: GamePack,
  log: RunLog,
  input: StepInput,
  result: StepResult,
): RunLog {
  if (!result.ok) return log;
  if (log.packHash !== packHash(pack)) return log;
  const idx = log.turns.length;
  const prevHash = idx === 0 ? log.genesisHash : log.turns[idx - 1].hash;
  // Drop `undefined` optional fields: canonical JSON refuses them, and the
  // replayed input is parsed back from JSON during verification anyway.
  const safeInput = JSON.parse(JSON.stringify(input)) as StepInput;
  const payload = {
    idx,
    input: safeInput,
    narration: result.narration,
    events: result.events,
    stateHash: stateHash(result.state),
  };
  const record: TurnRecord = {
    ...payload,
    prevHash,
    hash: hashTurnPayload(prevHash, payload),
  };
  return {
    ...log,
    turns: [...log.turns, record],
    finalStateHash: payload.stateHash,
  };
}

export function replayTurnLabel(
  pack: GamePack,
  input: StepInput,
  index: number,
  labels?: string[],
): string {
  const stored = labels && labels[index];
  if (typeof stored === 'string' && stored.trim()) return stored;
  if (input.kind === 'text') return input.text;
  if (input.kind === 'choice') {
    for (const scene of Object.values(pack.scenes)) {
      const choices = [...(scene.choices ?? []), ...(scene.turn?.choices ?? [])];
      const hit = choices.find((choice) => choice.id === input.id);
      if (hit) return hit.label;
    }
    return input.id;
  }
  if (input.kind === 'timeout') return 'timeout';
  return input.kind;
}

/** Read-only timeline: narration and the player's choice per turn. */
export function replayTimeline(entry: ReplayEntry): ReplayTurnView[] {
  return entry.log.turns.map((turn, index) => ({
    index: turn.idx + 1,
    label: replayTurnLabel(entry.pack, turn.input, index, entry.labels),
    narration: Array.isArray(turn.narration) ? turn.narration.slice() : [],
  }));
}

export function verifyReplayEntry(entry: ReplayEntry): ReplayCheck {
  let result: VerifyResult;
  try {
    result = verifyRunLog(entry.pack, entry.log);
  } catch {
    return {
      ok: false,
      reason: 'corrupt',
      messageKey: REPLAY_MESSAGE_KEYS.corrupt,
      brokenAt: null,
    };
  }
  if (!result.ok) {
    return {
      ok: false,
      reason: 'tampered',
      messageKey: REPLAY_MESSAGE_KEYS.tampered,
      brokenAt: result.brokenAt ?? null,
    };
  }
  return { ok: true, finalState: result.state, timeline: replayTimeline(entry) };
}

export function buildReplayEntry(input: {
  pack: GamePack;
  log: RunLog | null;
  labels?: string[];
  outcome: string | null;
  calls: number;
  usage: Usage | null;
  endedAt: string;
  id?: string;
}): ReplayEntry | null {
  const { pack, log } = input;
  if (!log || log.packHash !== packHash(pack)) return null;
  const outcomeTitle = input.outcome
    ? (pack.outcomes?.[input.outcome]?.title ?? input.outcome)
    : null;
  const id = input.id ?? `${pack.id}-${input.endedAt.replace(/[^0-9A-Za-z]/g, '')}`;
  return {
    format: REPLAY_FORMAT,
    id,
    packId: pack.id,
    packVersion: pack.version,
    packHash: packHash(pack),
    title: pack.title,
    outcome: input.outcome,
    outcomeTitle,
    endedAt: input.endedAt,
    turns: log.turns.length,
    calls: input.calls,
    usage: input.usage,
    labels: input.labels ? input.labels.slice() : [],
    pack,
    log,
  };
}

export function replaySummary(entry: ReplayEntry): ReplaySummary {
  return {
    id: entry.id,
    packId: entry.packId,
    title: entry.title,
    outcome: entry.outcome,
    outcomeTitle: entry.outcomeTitle,
    endedAt: entry.endedAt,
    turns: entry.turns,
  };
}

/** Parse a stored replay; never throws — a broken blob is a reason, not a crash. */
export function parseReplayEntry(raw: unknown): ReplayEntry | null {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entry = value as Partial<ReplayEntry>;
  if (entry.format !== REPLAY_FORMAT || typeof entry.id !== 'string') return null;
  if (
    !entry.pack ||
    typeof entry.pack !== 'object' ||
    !entry.log ||
    typeof entry.log !== 'object'
  ) {
    return null;
  }
  if (!Array.isArray(entry.log.turns)) return null;
  return {
    ...(entry as ReplayEntry),
    labels: Array.isArray(entry.labels) ? entry.labels : [],
    turns: typeof entry.turns === 'number' ? entry.turns : entry.log.turns.length,
  };
}
