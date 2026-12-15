/**
 * 每日一局 (T783) — one agent-made pack per local day, same day = same game.
 *
 * Flow: estimate (tokens only) → ask the agent once (retry once) → validate the
 * whole pack against the DSL → quality gate (≥3 turns, reachable win + lose, no
 * loop / dead end) → cache by local date (`nini.entertainment.daily.1.<date>`).
 * Any generation failure falls back to a deterministic built-in pack and keeps
 * the reason; offline / old daemon is an explicit unavailable reason, not an
 * empty button.
 */

import { assertValidPack, startRun, step, validatePack } from '@nini/game-runtime';
import type { GamePack, GameState, TurnRequest } from '@nini/game-runtime';
import { BUILT_IN_PACKS } from '@nini/game-runtime/packs';
import { extractJson, type AgentPort } from './agent';
import { sumUsage, type Usage } from './cost';
import type { KeyValueStorage } from './archive';

export const DAILY_FORMAT = 'nini.game.daily/1';
export const DAILY_KEY_PREFIX = 'nini.entertainment.daily.1.';
export const DAILY_QUESTION_SCHEMA = {
  type: 'object',
  required: ['dsl', 'id', 'version', 'class', 'title', 'start', 'scenes', 'outcomes'],
};

export interface DailyEstimate {
  calls: number;
  promptChars: number;
  inTokens: number;
  outTokens: number;
  tokens: number;
}

export type DailyFallbackReason =
  | 'offline'
  | 'old_daemon'
  | 'agent_failed'
  | 'invalid_pack'
  | 'quality_loop'
  | 'quality_turns'
  | 'quality_outcome';

export interface DailyRecord {
  format: typeof DAILY_FORMAT;
  date: string;
  seed: number;
  source: 'agent' | 'builtin';
  pack: GamePack;
  fallbackReason: DailyFallbackReason | null;
  estimate: DailyEstimate;
  calls: number;
  usage: Usage | null;
  generatedAt: string;
}

export interface DailyAvailability {
  available: boolean;
  reasonKey: string | null;
}

export function dailyKey(date: string): string {
  return `${DAILY_KEY_PREFIX}${date}`;
}

/** Local calendar date `YYYY-MM-DD` (not UTC — "today" is the player's day). */
export function localDateKey(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Stable 32-bit seed for a date string (FNV-1a), same date ⇒ same seed. */
export function dailySeed(date: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < date.length; index += 1) {
    hash ^= date.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % 1_000_000_000;
}

export function buildDailyPrompt(date: string): string {
  const id = `daily-${date}`;
  return [
    `请为 ${date} 设计一局新的中文文字冒险游戏，只返回一个 nini.game/1 的 JSON 游戏包。`,
    '',
    '硬性要求：',
    `1. dsl 为 "nini.game/1"，id 为 "${id}"，version 为 1，class 为 "E"，locale 为 "zh"，requires_model 为 false。`,
    '2. 标题 ≤30 字；tagline ≤70 字；objective ≤80 字；mood ≤200 字；不得出现 URL、路径、脚本、赌博/押注/金钱内容。',
    '3. 所有回合都是 choice 回合；每个场景的 choices 有 2–3 个选项，提供清晰的线索与分支。',
    '4. 玩家从 start 开始至少走 3 个回合才能到达结局；不能有走不到结局的死循环。',
    '5. outcomes 至少包含一个 tone 为 "win" 的结局和一个 tone 为 "lose" 的结局，且都从场景可到达。',
    '6. 场景数 4–10；每个 scene 只有 narration、turn{kind:"choice",label}、choices，以及给结局场景的 on_enter:[{op:"end",outcome:"..."}]。',
    '7. 不要使用 ask、text/auto/round 回合，不要使用 vars/endings 除非确有需要。',
    '',
    '只返回 JSON 对象，不要代码块、不要解释、不要多余文字。',
  ].join('\n');
}

/** Pre-generation estimate — tokens only, never money. */
export function dailyEstimate(date: string): DailyEstimate {
  const promptChars = buildDailyPrompt(date).length;
  const inTokens = Math.round(promptChars / 2.2);
  const outTokens = 1500;
  return {
    calls: 1,
    promptChars,
    inTokens,
    outTokens,
    tokens: inTokens + outTokens,
  };
}

export function dailyAvailability(
  mode: 'nini' | 'local',
  options: { oldDaemon?: boolean } = {},
): DailyAvailability {
  if (mode === 'local') {
    return { available: false, reasonKey: 'entertainment.daily.unavailable.offline' };
  }
  if (options.oldDaemon === true) {
    return { available: false, reasonKey: 'entertainment.daily.unavailable.oldDaemon' };
  }
  return { available: true, reasonKey: null };
}

export function fallbackReasonKey(reason: DailyFallbackReason): string {
  return `entertainment.daily.fallback.${reason}`;
}

/** Deterministic built-in pack when generation fails (same date ⇒ same pack). */
export function fallbackPackFor(date: string): GamePack {
  const offline = BUILT_IN_PACKS.filter((pack) => pack.requires_model === false);
  const pool = offline.length > 0 ? offline : BUILT_IN_PACKS;
  return pool[dailySeed(date) % pool.length];
}

export interface QualityResult {
  ok: boolean;
  reason: Extract<
    DailyFallbackReason,
    'invalid_pack' | 'quality_loop' | 'quality_turns' | 'quality_outcome'
  > | null;
}

/**
 * Quality lower bound (T783): valid pack, choice-only turns, ≥3 turns before
 * every ending, both win and lose reachable, and no dead end / closed loop.
 */
export function checkPackQuality(pack: GamePack): QualityResult {
  const validation = validatePack(pack);
  if (!validation.ok) return { ok: false, reason: 'invalid_pack' };
  const tones = new Set<string>();
  const terminalTurns: number[] = [];
  let nonChoice = false;
  let deadEnd = false;
  const maxNodes = 400;
  const visited = new Map<string, { scene: string; vars: string }>();
  const edges = new Map<string, string[]>();
  const terminalNodes = new Set<string>();

  const keyOf = (state: GameState): string => `${state.scene}|${JSON.stringify(state.vars)}`;
  const queue: Array<{ key: string; state: GameState; pending: TurnRequest | null }> = [];
  const start = startRun(pack, { seed: dailySeed(pack.id) });
  const rootKey = keyOf(start.state);
  visited.set(rootKey, { scene: start.state.scene, vars: JSON.stringify(start.state.vars) });
  queue.push({ key: rootKey, state: start.state, pending: start.pending });

  while (queue.length > 0 && visited.size <= maxNodes) {
    const current = queue.shift()!;
    if (current.state.ended || !current.pending) {
      terminalNodes.add(current.key);
      terminalTurns.push(current.state.turn);
      const tone = current.state.outcome
        ? (pack.outcomes?.[current.state.outcome]?.tone ?? 'neutral')
        : 'neutral';
      tones.add(tone);
      continue;
    }
    if (current.pending.kind !== 'choice' || current.pending.choices.length === 0) {
      nonChoice = true;
      deadEnd = true;
      continue;
    }
    const successors: string[] = [];
    for (const choice of current.pending.choices) {
      const next = step(pack, current.state, { kind: 'choice', id: choice.id });
      if (!next.ok) {
        deadEnd = true;
        continue;
      }
      const nextKey = keyOf(next.state);
      successors.push(nextKey);
      if (!visited.has(nextKey)) {
        visited.set(nextKey, { scene: next.state.scene, vars: JSON.stringify(next.state.vars) });
        queue.push({ key: nextKey, state: next.state, pending: next.pending });
      }
    }
    edges.set(current.key, successors);
    if (successors.length === 0) deadEnd = true;
  }
  if (visited.size > maxNodes) deadEnd = true;

  if (nonChoice || deadEnd || terminalTurns.length === 0) {
    return { ok: false, reason: 'quality_loop' };
  }
  // Every visited node must be able to reach an ending (a closed loop cannot).
  const canReach = new Set<string>(terminalNodes);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [from, tos] of edges) {
      if (canReach.has(from)) continue;
      if (tos.some((to) => canReach.has(to))) {
        canReach.add(from);
        grew = true;
      }
    }
  }
  if ([...visited.keys()].some((key) => !canReach.has(key))) {
    return { ok: false, reason: 'quality_loop' };
  }
  if (terminalTurns.some((turns) => turns < 3)) {
    return { ok: false, reason: 'quality_turns' };
  }
  if (!tones.has('win') || !tones.has('lose')) {
    return { ok: false, reason: 'quality_outcome' };
  }
  return { ok: true, reason: null };
}

export interface DailyCache {
  read(date: string): Promise<DailyRecord | null>;
  write(record: DailyRecord): Promise<void>;
}

export interface DailyDeps {
  date: string;
  now: () => number;
  storage?: KeyValueStorage;
  cache?: DailyCache;
  port?: AgentPort;
  available?: boolean;
  unavailableReasonKey?: string | null;
  /** Max generation attempts (default 2 = retry once). */
  attempts?: number;
  /** Injected for tests. */
  delay?: (ms: number) => Promise<void>;
}

export interface DailyResult {
  available: boolean;
  reasonKey: string | null;
  cached: boolean;
  record: DailyRecord | null;
}

function parseDailyRecord(raw: unknown, date: string): DailyRecord | null {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Partial<DailyRecord>;
  if (record.format !== DAILY_FORMAT || record.date !== date) return null;
  if (!record.pack || typeof record.pack !== 'object') return null;
  if (!validatePack(record.pack).ok) return null;
  return record as DailyRecord;
}

async function readCached(deps: DailyDeps): Promise<DailyRecord | null> {
  try {
    if (deps.cache) {
      const record = await deps.cache.read(deps.date);
      if (!record) return null;
      return parseDailyRecord(record, deps.date);
    }
    if (!deps.storage) return null;
    const raw = await deps.storage.getItem(dailyKey(deps.date));
    return parseDailyRecord(raw, deps.date);
  } catch {
    return null;
  }
}

async function writeCached(deps: DailyDeps, record: DailyRecord): Promise<void> {
  try {
    if (deps.cache) {
      await deps.cache.write(record);
      return;
    }
    if (!deps.storage) return;
    await deps.storage.setItem(dailyKey(deps.date), JSON.stringify(record));
  } catch {
    // Storage failure must not lose today's game.
  }
}

export async function ensureDailyGame(deps: DailyDeps): Promise<DailyResult> {
  const cached = await readCached(deps);
  if (cached) {
    return { available: true, reasonKey: null, cached: true, record: cached };
  }
  if (deps.available === false) {
    return {
      available: false,
      reasonKey: deps.unavailableReasonKey ?? 'entertainment.daily.unavailable.offline',
      cached: false,
      record: null,
    };
  }
  const estimate = dailyEstimate(deps.date);
  const seed = dailySeed(deps.date);
  const prompt = buildDailyPrompt(deps.date);
  const attempts = Math.max(1, deps.attempts ?? 2);
  let pack: GamePack | null = null;
  let fallbackReason: DailyFallbackReason | null = null;
  let calls = 0;
  let usage: Usage | null = null;

  if (!deps.port) {
    fallbackReason = 'agent_failed';
  } else {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let outcome: Awaited<ReturnType<AgentPort['ask']>>;
      try {
        outcome = await deps.port.ask({ prompt, schema: DAILY_QUESTION_SCHEMA });
      } catch {
        fallbackReason = 'agent_failed';
        break;
      }
      if (!outcome.ok) {
        fallbackReason = 'agent_failed';
        continue;
      }
      const parsed = extractJson(
        typeof outcome.data === 'string' ? outcome.data : JSON.stringify(outcome.data),
      );
      const candidate = parsed ?? outcome.data;
      let valid: GamePack;
      try {
        valid = assertValidPack(candidate);
      } catch {
        fallbackReason = 'invalid_pack';
        continue;
      }
      const quality = checkPackQuality(valid);
      if (!quality.ok) {
        fallbackReason = quality.reason ?? 'invalid_pack';
        continue;
      }
      pack = valid;
      fallbackReason = null;
      break;
    }
    usage = deps.port.usage() ?? usage;
    calls = deps.port.calls;
    if (!pack) fallbackReason = fallbackReason ?? 'agent_failed';
  }

  const source: 'agent' | 'builtin' = pack ? 'agent' : 'builtin';
  const finalPack = pack ?? fallbackPackFor(deps.date);
  const record: DailyRecord = {
    format: DAILY_FORMAT,
    date: deps.date,
    seed,
    source,
    pack: finalPack,
    fallbackReason: pack ? null : fallbackReason,
    estimate,
    calls,
    usage: usage ?? sumUsage([]),
    generatedAt: new Date(deps.now()).toISOString(),
  };
  await writeCached(deps, record);
  return { available: true, reasonKey: null, cached: false, record };
}
