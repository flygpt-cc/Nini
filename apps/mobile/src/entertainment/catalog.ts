/**
 * The entertainment home catalogue.
 *
 * Pure module: it reads the eight built-in packs (shipped as data by
 * `@nini/game-runtime/packs`) and projects the fields a card needs. No React,
 * no storage, no network — the test compiles it with `tsc` and asserts all
 * eight cards without a device.
 *
 * Two kinds of copy live here and they are deliberately different:
 *   - **content** (title / tagline) comes from the pack, which declares
 *     `locale: "zh"` — a pack is data, not UI copy;
 *   - **chrome** (the class label, the "calls" caption) is an i18n key so the
 *     phone can say 主持人 / Host for the same pack.
 */

import { BUILT_IN_PACKS } from '@nini/game-runtime/packs';
import type { ClassId, GamePack } from '@nini/game-runtime';

export type CardKind = 'text' | 'visual';

export interface PackCard {
  id: string;
  title: string;
  /** The pack's one-line hook, shown under the title. */
  oneLiner: string;
  /** `text` = nini.game/1 React/RN pack; `visual` = NGE .ngepack card. */
  kind: CardKind;
  klass: ClassId;
  minutes: number;
  /** Expected model calls for one run; 0 when the pack needs no model. */
  calls: number;
  /** True = fully playable with no model at all (not merely degradable). */
  offline: boolean;
  difficulty: 'easy' | 'normal' | 'hard';
}

/**
 * Expected calls for one run (§7.1: "calls = estimate.turns 或 max_turns").
 *
 * `requires_model: false` is the one signal that a pack has no model path at
 * all (互动剧 / 谜题集 / 成语接龙), so the honest estimate is **zero** — showing
 * "1 call" because the schema's minimum is 1 would be a made-up number.
 */
export function estimateCalls(pack: GamePack): number {
  if (pack.requires_model === false) return 0;
  const turns = pack.estimate?.turns ?? 20;
  const cap = pack.model_policy?.calls_cap ?? 40;
  return Math.max(0, Math.min(turns, cap));
}

/** i18n key for the class chip — the user never sees a bare "B". */
export function classLabelKey(klass: ClassId): string {
  return `entertainment.class.${klass}`;
}

export function packCard(pack: GamePack): PackCard {
  return {
    id: pack.id,
    title: pack.title,
    oneLiner: pack.tagline ?? pack.objective ?? '',
    kind: 'text',
    klass: pack.class,
    minutes: pack.minutes ?? 10,
    calls: estimateCalls(pack),
    offline: pack.requires_model === false,
    difficulty: pack.difficulty ?? 'normal',
  };
}

export function packCards(packs: readonly GamePack[] = BUILT_IN_PACKS): PackCard[] {
  return packs.map(packCard);
}

/**
 * T899 — the offline footnote's pack names, derived from the cards themselves.
 *
 * The copy (`entertainment.home.offlineNote`) is a `{packs}` template; adding
 * or flipping a pack's `requires_model` changes the footnote without touching
 * the copy. Chinese uses the corner-bracket list; English an Oxford-free
 * "A, B and C" list.
 */
export function offlinePackList(
  cards: readonly PackCard[],
  lang: 'zh' | 'en' = 'zh',
): string {
  const titles = cards.filter((card) => card.offline).map((card) => card.title);
  if (lang === 'zh') return titles.map((title) => `「${title}」`).join('');
  if (titles.length <= 1) return titles.join('');
  return `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}
