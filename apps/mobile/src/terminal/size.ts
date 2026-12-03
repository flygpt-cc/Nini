/**
 * `cols` / `rows` for the PTY, estimated from the pane we draw into.
 *
 * The shell only needs a plausible grid: the phone cannot use a real terminal
 * cell metric, so we divide the usable width/height by the metrics of the
 * monospace style the transcript uses (Menlo at 13pt ≈ 7.2 × 17.5pt plus
 * padding). Defaults are the requested 100×30 until a layout exists.
 */

export interface TerminalSize {
  cols: number;
  rows: number;
}

export const DEFAULT_TERMINAL_SIZE: TerminalSize = { cols: 100, rows: 30 };

/**
 * Floor for `cols`. The phone screen is narrower than this many monospace cells,
 * but a shell that wraps the prompt line makes zsh redraw it with `\r` +
 * erase-line sequences — and this screen renders a *transcript*, not a grid, so
 * the redraw reads as garbled text. 100 columns keeps ordinary commands on one
 * logically-unwrapped line; the RN `<Text>` does the visual wrapping.
 */
const MIN_COLS = 100;

const CELL_WIDTH = 7.2;
const LINE_HEIGHT = 17.5;
const HORIZONTAL_PADDING = 24;
const VERTICAL_CHROME = 96;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function estimateTerminalSize(width: number, height: number): TerminalSize {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return DEFAULT_TERMINAL_SIZE;
  }
  return {
    cols: clamp(Math.floor((width - HORIZONTAL_PADDING) / CELL_WIDTH), MIN_COLS, 200),
    rows: clamp(Math.floor((height - VERTICAL_CHROME) / LINE_HEIGHT), 10, 80),
  };
}
