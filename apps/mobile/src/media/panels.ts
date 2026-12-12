/**
 * Storyboard panels: lazy loading with per-panel failure isolation — pure.
 *
 * A storyboard is N frames stacked vertically. Two promises the UI makes:
 *
 *   1. **lazy** — only the cells near the viewport are asked for; scrolling
 *      pulls the next batch. `panelLoadPlan` is the single decision of *which*
 *      indices to request for a given window;
 *   2. **isolated** — every cell has its own phase. A 404 / decode failure on
 *      panel 2 shows a retry on panel 2 and nothing else; the transcript and the
 *      other panels keep their pixels. Retry is explicit (an errored cell is
 *      never auto-refetched in a loop).
 *
 * Dependency-free so `scripts/media.test.mjs` drives it with the workspace tsc.
 */

export type PanelPhase = 'idle' | 'loading' | 'loaded' | 'error';

export interface PanelView {
  phase: PanelPhase;
  /** ETag learned from the last successful load (for `If-None-Match`). */
  etag: string | null;
  /** Failed attempts so far — used to cap automatic retries at zero. */
  attempts: number;
}

export type PanelsState = PanelView[];

export type PanelAction =
  | { type: 'load'; index: number }
  | { type: 'loaded'; index: number; etag: string | null }
  | { type: 'failed'; index: number }
  | { type: 'retry'; index: number };

/** `count` idle cells. */
export function initialPanels(count: number): PanelsState {
  const total = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return Array.from({ length: total }, () => ({
    phase: 'idle' as const,
    etag: null,
    attempts: 0,
  }));
}

function replaceAt(state: PanelsState, index: number, panel: PanelView): PanelsState {
  if (!Number.isInteger(index) || index < 0 || index >= state.length) return state;
  const next = state.slice();
  next[index] = panel;
  return next;
}

export function panelsReducer(state: PanelsState, action: PanelAction): PanelsState {
  const current = state[action.index];
  if (!current) return state;
  switch (action.type) {
    case 'load':
      // Loading an already-loaded / already-loading cell is a no-op.
      if (current.phase === 'loaded' || current.phase === 'loading') return state;
      return replaceAt(state, action.index, { ...current, phase: 'loading' });
    case 'loaded':
      return replaceAt(state, action.index, {
        phase: 'loaded',
        etag: action.etag ?? current.etag,
        attempts: current.attempts,
      });
    case 'failed':
      return replaceAt(state, action.index, {
        ...current,
        phase: 'error',
        attempts: current.attempts + 1,
      });
    case 'retry':
      if (current.phase !== 'error') return state;
      return replaceAt(state, action.index, {
        ...current,
        phase: 'loading',
        attempts: current.attempts + 1,
      });
    default:
      return state;
  }
}

/**
 * The indices a viewport should request: every cell inside the window that has
 * not been loaded / loading / errored already. Errored cells are excluded until
 * the user taps retry, so a dead URL cannot spin forever.
 */
export function panelLoadPlan(state: PanelsState, firstVisible: number, preload = 1): number[] {
  if (!Number.isFinite(firstVisible) || firstVisible < 0 || firstVisible >= state.length) {
    return [];
  }
  const window = visiblePanelWindowFromFirst(state.length, firstVisible, preload);
  const plan: number[] = [];
  for (let index = window.first; index <= window.last; index += 1) {
    if (state[index]?.phase === 'idle') plan.push(index);
  }
  return plan;
}

/** A viewport window expanded by `preload` cells on each side, clamped. */
function visiblePanelWindowFromFirst(
  count: number,
  firstVisible: number,
  preload: number,
): { first: number; last: number } {
  if (count <= 0) return { first: 0, last: -1 };
  const start = Number.isFinite(firstVisible) ? Math.floor(firstVisible) : 0;
  const pad = Number.isFinite(preload) && preload > 0 ? Math.floor(preload) : 0;
  const first = Math.max(0, Math.min(count - 1, start - pad));
  const last = Math.max(first, Math.min(count - 1, start + pad));
  return { first, last };
}

/**
 * Which cells overlap the viewport (plus one neighbour on each side).
 *
 * `first` is the cell at the top edge rounded down; `last` is the cell at the
 * bottom edge rounded up, then both are expanded by one and clamped. A zero
 * count answers `{ first: 0, last: -1 }` (an empty range).
 */
export function visiblePanelWindow(
  scrollY: number,
  rowHeight: number,
  viewportHeight: number,
  count: number,
): { first: number; last: number } {
  if (!Number.isFinite(count) || count <= 0) return { first: 0, last: -1 };
  const row = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 1;
  const y = Number.isFinite(scrollY) && scrollY > 0 ? scrollY : 0;
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : row;
  const rawFirst = Math.floor(y / row);
  const rawLast = Math.ceil((y + height) / row) - 1;
  // Scrolled past the last cell: show the tail (one neighbour of context),
  // never an empty window that would leave the screen blank.
  if (rawFirst >= count) {
    return { first: Math.max(0, count - 2), last: count - 1 };
  }
  const first = Math.max(0, Math.min(count - 1, rawFirst - 1));
  const last = Math.max(first, Math.min(count - 1, rawLast + 1));
  return { first, last };
}

/** Only an errored cell offers the retry affordance. */
export function panelRetryable(state: PanelsState, index: number): boolean {
  return state[index]?.phase === 'error';
}
