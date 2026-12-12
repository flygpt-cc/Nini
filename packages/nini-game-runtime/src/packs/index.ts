/**
 * The eight built-in packs that ship with v1 (§5.1).
 *
 * This directory is **data only**: `GamePack` literals, one file per pack, no
 * engine imports and no behaviour. Both clients (`apps/mobile`, `apps/web`)
 * read the same objects, which is why they live in the runtime package instead
 * of a client bundle: one source of truth for ids, copy and cost estimates.
 *
 * Adding a pack = adding a data file + one line here. Changing the DSL to fit a
 * pack is not allowed; if a pack cannot be expressed with §3.3's 15 atoms and
 * the 11 predicates, the pack is wrong.
 */

import { escapeRoom } from './escape-room';
import { idiomChain } from './idiom-chain';
import { interactiveDrama } from './interactive-drama';
import { lieDetector } from './lie-detector';
import { riddleSet } from './riddle-set';
import { soupSeaTurtle } from './soup-sea-turtle';
import { twentyQuestions } from './twenty-questions';
import { wordGuess } from './word-guess';
import type { GamePack } from '../types';

/** Stable display order: 陪我玩 (D) → 出题给我 (B) → 讲故事 (E). */
export const BUILT_IN_PACKS: readonly GamePack[] = [
  idiomChain,
  wordGuess,
  lieDetector,
  soupSeaTurtle,
  twentyQuestions,
  escapeRoom,
  interactiveDrama,
  riddleSet,
];

export const BUILT_IN_PACK_IDS: readonly string[] = BUILT_IN_PACKS.map((pack) => pack.id);

export function builtInPack(id: string): GamePack | undefined {
  return BUILT_IN_PACKS.find((pack) => pack.id === id);
}

export {
  escapeRoom,
  idiomChain,
  interactiveDrama,
  lieDetector,
  riddleSet,
  soupSeaTurtle,
  twentyQuestions,
  wordGuess,
};
