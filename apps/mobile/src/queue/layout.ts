/**
 * Queue strip geometry (pure, unit-tested) — contract §28.
 *
 * The strip sits directly above the composer, inside the same measured bottom
 * band. That makes it *chrome*: every point it takes comes out of the same
 * budget the `/` sheet and the approval cards live in, and the composer keeps
 * its "always above the keyboard" invariant.
 *
 * Three rows is the cap (a phone at 390pt shows `#1`, `#2`, `#3` and scrolls);
 * an empty queue paints nothing at all — no reserved gap, no placeholder.
 *
 * Pure module: no React, no `react-native` import, so a node test can compile
 * it with `tsc` and import exactly what `ChatScreen` / `QueueBar` use.
 */

/** One queue row: 32pt keeps `↑` / `×` a real 44pt target with `hitSlop`. */
export const QUEUE_ROW_HEIGHT = 32;

/** Rows visible before the strip scrolls. */
export const QUEUE_ROWS_VISIBLE = 3;

/** `队列 2  ·  ↑ 插队` caption line. */
export const QUEUE_TITLE_HEIGHT = 22;

/** Vertical padding of the strip (top + bottom). */
export const QUEUE_PADDING = 6;

/** Caption + three rows + padding = the tallest the strip ever gets. */
export const QUEUE_MAX_HEIGHT =
  QUEUE_TITLE_HEIGHT + QUEUE_PADDING + QUEUE_ROW_HEIGHT * QUEUE_ROWS_VISIBLE;

/** Longest text fragment shown per row (the list itself keeps the full text). */
export const QUEUE_TEXT_MAX_CHARS = 50;

/** Transcript rows that must stay visible while the queue is on screen. */
export const QUEUE_MIN_TRANSCRIPT = 72;

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function count(items: number): number {
  const value = finite(items);
  return value <= 0 ? 0 : Math.floor(value);
}

/** Natural height for a queue of `items` rows: 0 when empty. */
export function queueNaturalHeight(items: number): number {
  const rows = Math.min(count(items), QUEUE_ROWS_VISIBLE);
  if (rows <= 0) return 0;
  return QUEUE_TITLE_HEIGHT + QUEUE_PADDING + QUEUE_ROW_HEIGHT * rows;
}

/**
 * The strip's height for a budget. `room <= 0` or "caption + one row does not
 * fit" ⇒ 0: the strip hides instead of pushing the composer under the keyboard
 * (the same priority the `/` sheet learned in N88).
 */
export function queueBarHeight(items: number, room: number): number {
  const natural = queueNaturalHeight(items);
  if (natural <= 0) return 0;
  const available = Math.max(0, finite(room));
  if (available < QUEUE_TITLE_HEIGHT + QUEUE_ROW_HEIGHT) return 0;
  return Math.min(natural, Math.floor(available));
}

export interface QueueLayoutInput {
  /** Measured chat pane (window minus the shell chrome above it). */
  paneHeight: number;
  /** Keyboard overlap from `useKeyboardInset` (0 when hidden / floating). */
  keyboardInset: number;
  /** Measured header + banner band. */
  topHeight: number;
  /** Measured composer only (the fixed anchor at the bottom). */
  composerHeight: number;
  /**
   * Fixed chrome outside the measured bands that still eats the same budget.
   * The chat screen passes 0 (reasoning lives inside the transcript since the
   * third pass); kept for callers that stack their own fixed chrome.
   */
  reserved?: number;
  /** Waiting prompts for the open session. */
  items: number;
  /** Rows the queue scrolls through (cap 3). */
  minTranscript?: number;
}

export interface QueueStack {
  /** Height the strip may paint (0 = hidden). */
  queueHeight: number;
  /** `maxHeight` for the row scroller (caption excluded). */
  rowsMaxHeight: number;
  /** Rows visible at this height. */
  rowsVisible: number;
  queueVisible: boolean;
  /**
   * The measured bottom band the composer sits in, queue included. Pass this to
   * `composerLayout({bottomHeight})` so the `/` sheet budget sees the strip.
   */
  bottomHeight: number;
  /** Bottom of the composer in pane coordinates == keyboard top when it fits. */
  composerBottom: number;
  keyboardTop: number;
  fits: boolean;
}

/**
 * One frame of the bottom stack with the queue strip included.
 *
 * `queueHeight` is subtracted from the same budget as the composer, so the
 * composer can never be pushed under the keyboard by an appearing queue; the
 * sheet above both shrinks first (see `composerLayout` for that half).
 */
export function queueLayout({
  paneHeight,
  keyboardInset,
  topHeight,
  composerHeight,
  reserved = 0,
  items,
  minTranscript = QUEUE_MIN_TRANSCRIPT,
}: QueueLayoutInput): QueueStack {
  const height = Math.max(0, finite(paneHeight));
  const inset = Math.min(Math.max(0, finite(keyboardInset)), height);
  const top = Math.max(0, finite(topHeight));
  const composer = Math.max(0, finite(composerHeight));
  const keep = Math.max(0, finite(minTranscript));
  const fixed = Math.max(0, finite(reserved));

  const room = height - inset - top - composer - keep - fixed;
  const queueHeight = queueBarHeight(items, room);
  const rowsMaxHeight = Math.max(0, queueHeight - QUEUE_TITLE_HEIGHT - QUEUE_PADDING);
  const rowsVisible =
    queueHeight <= 0
      ? 0
      : Math.min(count(items), Math.max(0, Math.floor(rowsMaxHeight / QUEUE_ROW_HEIGHT)));

  const box = height - inset;
  const stacked = top + queueHeight + composer;
  const overflow = Math.max(0, stacked - box);
  return {
    queueHeight,
    rowsMaxHeight,
    rowsVisible,
    queueVisible: queueHeight > 0,
    bottomHeight: composer + queueHeight,
    composerBottom: box + overflow,
    keyboardTop: box,
    fits: overflow <= 0.5,
  };
}
