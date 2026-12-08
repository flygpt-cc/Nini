/**
 * `/loop` 运行态的最小客户端缓存（设计 §5 / §6.2 事件）。
 *
 * 控制台有两个消费者：
 *   - `LoopChip`：chip 文案 + sheet 的开关与暂停/继续/停止；
 *   - `ChatView`：转录里的「第 N 轮」分隔线（按 `loop.round` 插在 assistant
 *     消息前）与「已收工/已停」尾行。
 *
 * 所以状态放在一个小 store 里，而不是某个组件的 `useState`。事件只做**增量**
 * 合并（`loop.round` / `loop.phase` / `loop.paused` / `loop.finished`），完整
 * 状态由 `GET …/loop` 或 `POST/PATCH` 的响应替换；没有事件时也能靠一次 GET 恢复。
 */

import { create } from 'zustand';

import { parseLoopState, type LoopRound, type LoopState } from '../lib/loop';

export interface LoopEventLike {
  type: string;
  session?: string | null;
  data?: unknown;
}

interface LoopStore {
  bySession: Record<string, LoopState | null>;
  set(sessionId: string, state: LoopState | null): void;
  /** Fold one `loop.*` frame into the cached state (never a full replace). */
  applyEvent(event: LoopEventLike): void;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

/** `loop.round` names its message id under either `message` or `turn`. */
function roundFrom(data: Record<string, unknown>): LoopRound | null {
  const round = num(data.round);
  if (round === null || round <= 0) return null;
  const message =
    typeof data.message === 'string'
      ? data.message
      : typeof data.message_id === 'string'
        ? data.message_id
        : null;
  const turn = typeof data.turn === 'string' ? data.turn : null;
  return {
    round,
    ...(typeof data.phase === 'string' ? { phase: data.phase } : {}),
    ...(message ? { message } : {}),
    ...(turn ? { turn } : {}),
    ...(num(data.checks_passed) !== null ? { checks_passed: num(data.checks_passed)! } : {}),
    ...(num(data.checks_total) !== null ? { checks_total: num(data.checks_total)! } : {}),
    ...(num(data.wall_s) !== null ? { wall_s: num(data.wall_s)! } : {}),
  };
}

function mergeRound(rounds: LoopRound[], next: LoopRound): LoopRound[] {
  const rest = rounds.filter((item) => item.round !== next.round);
  return [...rest, next].sort((a, b) => a.round - b.round);
}

export const useLoopStore = create<LoopStore>()((set, get) => ({
  bySession: {},

  set(sessionId, state) {
    if (!sessionId) return;
    set((store) => ({ bySession: { ...store.bySession, [sessionId]: state } }));
  },

  applyEvent(event) {
    if (!event.type.startsWith('loop.')) return;
    const session = typeof event.session === 'string' ? event.session : '';
    if (!session) return;
    const data = record(event.data);
    const current = get().bySession[session] ?? null;
    const incoming = parseLoopState(data.loop ?? data.state ?? null);
    if (incoming) {
      get().set(session, incoming);
      return;
    }
    if (!current) return;
    const next: LoopState = { ...current, rounds: [...current.rounds], checks: [...current.checks] };
    if (event.type === 'loop.started') {
      const goal = typeof data.goal === 'string' ? data.goal : current.goal;
      get().set(session, { ...next, goal, status: 'running' });
      return;
    }
    if (event.type === 'loop.round') {
      const round = roundFrom(data);
      if (round) next.rounds = mergeRound(next.rounds, round);
      const ordinal = num(data.round);
      if (ordinal !== null) next.round = ordinal;
      if (typeof data.phase === 'string') {
        next.phase = data.phase === 'converge' ? 'converge' : 'explore';
      }
      get().set(session, next);
      return;
    }
    if (event.type === 'loop.phase') {
      next.phase = data.phase === 'converge' ? 'converge' : 'explore';
      get().set(session, next);
      return;
    }
    if (event.type === 'loop.paused') {
      get().set(session, { ...next, status: 'paused' });
      return;
    }
    if (event.type === 'loop.stopped') {
      get().set(session, { ...next, status: 'stopped' });
      return;
    }
    if (event.type === 'loop.finished') {
      const reason = typeof data.reason === 'string' ? data.reason : '';
      const status = reason === 'done' || data.done === true ? 'done' : 'stopped';
      get().set(session, { ...next, status, ...(reason ? { last_reason: reason } : {}) });
    }
  },
}));
