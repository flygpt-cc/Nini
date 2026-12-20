/**
 * `engine.compat-v1` — adapts the existing `nini.game/1` text packs and
 * `@nini/game-runtime` engine to the unified NGE entertainment catalog/session
 * surface (design §3.3, §6.3) without changing the v1 runtime or its 8 packs.
 *
 * The adapter talks to the v1 engine through a tiny `V1RuntimePort` so this
 * package stays dependency-free; callers pass the real `@nini/game-runtime`
 * functions (`validatePack`, `startRun`, `step`, `packHash`, …).
 */

import type { Platform } from './limits';
import { isPlainObject } from './result';

export const V1_DSL = 'nini.game/1';

export type ClassIdLike = 'A' | 'B' | 'C' | 'D' | 'E';

export interface V1PackLike {
  dsl: string;
  id: string;
  version: number;
  class: ClassIdLike | string;
  title: string;
  tagline?: string;
  objective?: string;
  minutes?: number;
  requires_model?: boolean;
  difficulty?: string;
  estimate?: { turns?: number };
  model_policy?: { calls_cap?: number };
  [key: string]: unknown;
}

export interface V1ValidationLike {
  ok: boolean;
  issues?: unknown[];
}

export interface V1StartResultLike {
  state: unknown;
  narration?: string[];
  events?: unknown[];
  finished: boolean;
  outcome: string | null;
  reason?: string | null;
  pending?: unknown;
  view?: unknown;
}

export interface V1StepResultLike {
  ok: boolean;
  error?: { code: string; message: string } | null;
  state: unknown;
  narration?: string[];
  events?: unknown[];
  finished: boolean;
  outcome: string | null;
  reason?: string | null;
  pending?: unknown;
  view?: unknown;
}

export interface V1RuntimePort {
  validatePack(pack: unknown): V1ValidationLike;
  startRun(pack: V1PackLike, options?: Record<string, unknown>): V1StartResultLike;
  step(pack: V1PackLike, state: unknown, input: unknown, rng?: unknown): V1StepResultLike;
  packHash(pack: V1PackLike): string;
}

export interface EntertainmentCard {
  id: string;
  title: string;
  oneLiner: string;
  /** `text` = existing nini.game/1 pack; `visual` = NGE `.ngepack`. */
  kind: 'text' | 'visual';
  gameFormat: typeof V1_DSL | 'nge.pack/1';
  platforms: Platform[];
  klass?: string;
  minutes?: number;
  calls?: number;
  offline?: boolean;
  difficulty?: string;
  packHash?: string;
}

export interface UnifiedSessionSnapshot {
  started: boolean;
  ended: boolean;
  outcome: string | null;
  turn: number;
  view: unknown;
  pending: unknown;
  error: string | null;
  stateHash: string | null;
}

export interface UnifiedGameSession {
  readonly card: EntertainmentCard;
  readonly packHash: string;
  start(): UnifiedSessionSnapshot;
  apply(input: unknown): UnifiedSessionSnapshot;
  snapshot(): UnifiedSessionSnapshot;
}

export function isV1Pack(value: unknown): value is V1PackLike {
  return isPlainObject(value) && value.dsl === V1_DSL && typeof value.id === 'string';
}

/** Same formula as the entertainment catalogue's `estimateCalls`. */
export function estimateV1Calls(pack: V1PackLike): number {
  if (pack.requires_model === false) return 0;
  const turns = pack.estimate?.turns ?? 20;
  const cap = pack.model_policy?.calls_cap ?? 40;
  return Math.max(0, Math.min(turns, cap));
}

export function adaptV1PackToCard(pack: V1PackLike, hash?: string): EntertainmentCard {
  if (!isV1Pack(pack)) {
    throw new Error('adaptV1PackToCard: expected a nini.game/1 pack');
  }
  return {
    id: pack.id,
    title: pack.title,
    oneLiner: pack.tagline ?? pack.objective ?? '',
    kind: 'text',
    gameFormat: V1_DSL,
    platforms: ['web', 'ios', 'android', 'desktop'],
    klass: typeof pack.class === 'string' ? pack.class : undefined,
    minutes: pack.minutes ?? 10,
    calls: estimateV1Calls(pack),
    offline: pack.requires_model === false,
    difficulty: pack.difficulty ?? 'normal',
    ...(hash ? { packHash: hash } : {}),
  };
}

/** Visual catalog card from a signed catalog entry (kind: visual). */
export function visualCardFromEntry(entry: {
  id: string;
  title?: string;
  version: string;
  packHash: string;
  platforms: Platform[];
  sizeBytes: number;
}): EntertainmentCard {
  return {
    id: entry.id,
    title: entry.title ?? entry.id,
    oneLiner: `NGE ${entry.version} · ${Math.round(entry.sizeBytes / 1024)} KiB`,
    kind: 'visual',
    gameFormat: 'nge.pack/1',
    platforms: [...entry.platforms],
    packHash: entry.packHash,
  };
}

export interface CompatV1Options {
  seed?: number;
  rng?: unknown;
  /** Default true: validate via the injected v1 port before starting. */
  validate?: boolean;
}

export function createCompatV1Adapter(
  port: V1RuntimePort,
  pack: V1PackLike,
  options: CompatV1Options = {},
): UnifiedGameSession {
  if (!isV1Pack(pack)) throw new Error('compat-v1: not a nini.game/1 pack');
  const hash = port.packHash(pack);
  const card = adaptV1PackToCard(pack, hash);
  let state: unknown = null;
  let started = false;
  let ended = false;
  let outcome: string | null = null;
  let view: unknown = null;
  let pending: unknown = null;
  let error: string | null = null;
  let turn = 0;
  let stateHash: string | null = null;

  const snapshot = (): UnifiedSessionSnapshot => ({
    started,
    ended,
    outcome,
    turn,
    view,
    pending,
    error,
    stateHash,
  });

  return {
    card,
    packHash: hash,
    start() {
      if (options.validate !== false) {
        const checked = port.validatePack(pack);
        if (!checked.ok) {
          error = 'pack validation failed';
          return snapshot();
        }
      }
      try {
        const result = port.startRun(pack, options.seed !== undefined ? { seed: options.seed } : {});
        state = result.state;
        started = true;
        ended = result.finished;
        outcome = result.outcome;
        view = result.view ?? null;
        pending = result.pending ?? null;
        error = null;
        turn = 0;
        stateHash = null;
      } catch (exc) {
        error = exc instanceof Error ? exc.message : String(exc);
      }
      return snapshot();
    },
    apply(input: unknown) {
      if (!started) {
        error = 'session not started';
        return snapshot();
      }
      if (ended) {
        error = 'run ended';
        return snapshot();
      }
      try {
        const result = port.step(pack, state, input, options.rng);
        if (!result.ok) {
          error = result.error?.message ?? 'step rejected';
          return snapshot();
        }
        state = result.state;
        ended = result.finished;
        outcome = result.outcome;
        view = result.view ?? view;
        pending = result.pending ?? null;
        error = null;
        turn += 1;
        // v1 does not expose stateHash on every port; leave null when absent.
        const maybeHash = (result as { stateHash?: unknown }).stateHash;
        stateHash = typeof maybeHash === 'string' ? maybeHash : null;
      } catch (exc) {
        error = exc instanceof Error ? exc.message : String(exc);
      }
      return snapshot();
    },
    snapshot,
  };
}
