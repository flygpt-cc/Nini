/**
 * Hashing helpers for packs, states and the replay chain.
 *
 * `hash_n = sha256(prev_hash + canonical_json(turn_n))` (§3.4). Keeping them in
 * one module avoids a cycle: `engine` needs `packHash/stateHash`, `replay` needs
 * all three plus `engine`.
 */

import { canonicalJson } from './canonical';
import { sha256Hex } from './sha256';
import type { GamePack, GameState, GameEvent, StepInput } from './types';

export function packHash(pack: GamePack): string {
  return sha256Hex(canonicalJson(pack));
}

export function stateHash(state: GameState): string {
  return sha256Hex(canonicalJson(state));
}

export interface TurnPayload {
  idx: number;
  input: StepInput;
  narration: string[];
  events: GameEvent[];
  stateHash: string;
}

export function hashTurnPayload(prevHash: string, payload: TurnPayload): string {
  return sha256Hex(`${prevHash}${canonicalJson(payload)}`);
}
