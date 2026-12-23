/**
 * Fixed-step ticker + input queue for real-time games (snake, falling blocks,
 * breakout, pong…). Pure: the same (ticker, deltaMs) always emits the same
 * ticks, so a replay of `[seed, inputs, ticks]` reproduces the exact state.
 */

export interface Ticker {
  /** Leftover milliseconds after the last emitted tick. */
  accMs: number;
  /** Monotonic tick counter; the n-th tick is passed as `reduce(state, tick, ctx.tick = n)`. */
  tick: number;
}

export const INITIAL_TICKER: Ticker = { accMs: 0, tick: 0 };

export interface AdvanceResult {
  ticker: Ticker;
  /** Tick numbers emitted by this call, in order. */
  ticks: number[];
}

/**
 * Consume `deltaMs` of elapsed time and emit whole `stepMs` ticks.
 *
 * `maxTicksPerCall` clamps a pathological frame (a tab restored after minutes):
 * the excess is dropped, never queued, so the tick counter cannot leap and the
 * game stays deterministic per (deltaMs, cap) pair.
 */
export function advanceTicker(
  ticker: Ticker,
  deltaMs: number,
  stepMs: number,
  maxTicksPerCall = 16,
): AdvanceResult {
  if (!(stepMs > 0)) throw new RangeError('advanceTicker: stepMs must be > 0');
  if (!(deltaMs >= 0)) throw new RangeError('advanceTicker: deltaMs must be >= 0');
  if (!(maxTicksPerCall >= 1)) throw new RangeError('advanceTicker: maxTicksPerCall must be >= 1');
  let accMs = ticker.accMs + deltaMs;
  let tick = ticker.tick;
  const ticks: number[] = [];
  while (accMs >= stepMs && ticks.length < maxTicksPerCall) {
    accMs -= stepMs;
    ticks.push((tick += 1));
  }
  if (accMs >= stepMs) accMs %= stepMs; // drop excess time rather than queue it
  return { ticker: { accMs, tick }, ticks };
}

/** FIFO input queue for real-time games (drained once per tick). */
export interface ActionQueue<A> {
  push(action: A): void;
  /** Returns the queued actions in FIFO order and empties the queue. */
  drain(): A[];
  size(): number;
}

export function createActionQueue<A>(): ActionQueue<A> {
  let items: A[] = [];
  return {
    push(action: A): void {
      items.push(action);
    },
    drain(): A[] {
      const out = items;
      items = [];
      return out;
    },
    size(): number {
      return items.length;
    },
  };
}
