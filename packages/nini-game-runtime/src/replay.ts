/**
 * Run logs, the replay hash chain and tamper detection (§3.4).
 *
 *   hash_n = sha256(prev_hash + canonical_json({idx, input, narration, events,
 *                                              stateHash}))
 *
 * The chain alone proves "this file was not edited" only against a casual
 * editor (SHA-256 is unkeyed, so a forger can rebuild it). `replayRunLog`
 * therefore re-executes every recorded input (model answers are embedded in
 * `input`, the model is never called again) and compares the resulting state
 * hash — that is what catches "hashes recomputed over fake states".
 */

import { canonicalJson } from './canonical';
import { startRun, step } from './engine';
import { hashTurnPayload, packHash, stateHash } from './hash';
import { sha256Hex } from './sha256';
import {
  DSL,
  type GamePack,
  type GameState,
  type RunLog,
  type RunLogStart,
  type RunOptions,
  type StepInput,
  type StepResult,
  type TurnRecord,
  type VerifyResult,
} from './types';
import { assertValidPack } from './validate';

function genesisHash(pack: GamePack, seed: number, log: Pick<RunLog, 'seats' | 'vars'>): string {
  const vars = log.vars ? canonicalJson(log.vars) : '';
  return sha256Hex(`${DSL}|${packHash(pack)}|${seed}|${canonicalJson(log.seats)}|${vars}`);
}

export function createRunLog(packInput: unknown, options: RunOptions = {}): RunLogStart {
  const pack = assertValidPack(packInput);
  const start = startRun(pack, options);
  const seats: Record<string, boolean> = {};
  for (const id of Object.keys(start.state.seats)) seats[id] = start.state.seats[id].alive;
  const seed = options.seed ?? 0;
  const log: RunLog = {
    dsl: DSL,
    packId: pack.id,
    packVersion: pack.version,
    packHash: packHash(pack),
    seed,
    seats,
    ...(options.vars ? { vars: options.vars } : {}),
    genesisHash: genesisHash(pack, seed, {
      seats,
      ...(options.vars ? { vars: options.vars } : {}),
    }),
    turns: [],
    finalStateHash: stateHash(start.state),
  };
  return { ...start, log };
}

function stateFromLog(pack: GamePack, log: RunLog): GameState {
  if (log.turns.length === 0) {
    return startRun(pack, { seed: log.seed, seats: log.seats, vars: log.vars }).state;
  }
  const verified = verifyRunLog(pack, log);
  if (!verified.ok || !verified.state) {
    throw new Error(`run log is not replayable: ${verified.reason ?? 'unknown'}`);
  }
  return verified.state;
}

/** Play one turn and append the resulting record to a new log. */
export function playTurn(
  packInput: unknown,
  log: RunLog,
  input: StepInput,
): { log: RunLog; result: StepResult } {
  const pack = assertValidPack(packInput);
  if (log.packHash !== packHash(pack)) throw new Error('run log belongs to a different pack');
  const state = stateFromLog(pack, log);
  const result = step(pack, state, input);
  if (!result.ok) return { log, result };

  const idx = log.turns.length;
  const prevHash = idx === 0 ? log.genesisHash : log.turns[idx - 1].hash;
  const payload = {
    idx,
    input,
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
    log: { ...log, turns: [...log.turns, record], finalStateHash: payload.stateHash },
    result,
  };
}

export interface VerifyOptions {
  /** verify the chain (and final state hash) but skip re-execution */
  chainOnly?: boolean;
}

export function verifyRunLog(
  packInput: unknown,
  log: RunLog,
  options: VerifyOptions = {},
): VerifyResult {
  const pack = assertValidPack(packInput);
  if (log.dsl !== DSL) return { ok: false, brokenAt: null, reason: 'dsl-mismatch' };
  if (log.packHash !== packHash(pack))
    return { ok: false, brokenAt: null, reason: 'pack-hash-mismatch' };

  let prev = log.genesisHash;
  for (let i = 0; i < log.turns.length; i += 1) {
    const turn = log.turns[i];
    if (turn.idx !== i) return { ok: false, brokenAt: i, reason: 'index' };
    if (turn.prevHash !== prev) return { ok: false, brokenAt: i, reason: 'prev-hash' };
    const expected = hashTurnPayload(prev, {
      idx: turn.idx,
      input: turn.input,
      narration: turn.narration,
      events: turn.events,
      stateHash: turn.stateHash,
    });
    if (expected !== turn.hash) return { ok: false, brokenAt: i, reason: 'chain-hash' };
    prev = turn.hash;
  }

  const start = startRun(pack, { seed: log.seed, seats: log.seats, vars: log.vars });
  let state = start.state;
  const expectedFinal =
    log.turns.length === 0 ? stateHash(state) : log.turns[log.turns.length - 1].stateHash;
  if (log.finalStateHash !== expectedFinal) {
    return {
      ok: false,
      brokenAt: log.turns.length === 0 ? null : log.turns.length - 1,
      reason: 'final-state-hash',
    };
  }
  if (options.chainOnly) {
    return { ok: true, brokenAt: null, reason: null, finalStateHash: expectedFinal };
  }

  for (let i = 0; i < log.turns.length; i += 1) {
    const turn = log.turns[i];
    const result = step(pack, state, turn.input);
    if (!result.ok) {
      return { ok: false, brokenAt: i, reason: `step-error:${result.error?.code ?? 'unknown'}` };
    }
    if (stateHash(result.state) !== turn.stateHash) {
      return { ok: false, brokenAt: i, reason: 'state-hash' };
    }
    if (JSON.stringify(result.narration) !== JSON.stringify(turn.narration)) {
      return { ok: false, brokenAt: i, reason: 'narration' };
    }
    state = result.state;
  }

  return { ok: true, brokenAt: null, reason: null, finalStateHash: stateHash(state), state };
}
