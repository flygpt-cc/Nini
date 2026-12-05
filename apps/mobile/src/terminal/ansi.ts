/**
 * PTY output → display text (pure, unit-tested).
 *
 * A shell is not a chat stream: it emits colour/OSC control sequences, redraws
 * its prompt line with `\r`, and never tells us that an escape sequence is
 * split across two reads. This module turns chunked bytes-as-text into a plain
 * transcript that a React Native `<Text>` can render:
 *
 *   1. strip ANSI (CSI, OSC titles, charset selects, stray control chars);
 *   2. hold back a trailing partial escape sequence until the next chunk;
 *   3. apply `\r` as "rewrite the current line" (progress bars, prompt redraw);
 *   4. cap the transcript at `limit` chars, cut on a line boundary.
 *
 * Everything returns a new value; the caller owns the state.
 */

export interface TerminalBuffer {
  /** Plain transcript, no ANSI, no `\r`. Trailing padding is trimmed. */
  text: string;
  /** Trailing incomplete escape sequence carried to the next chunk. */
  pending: string;
  /** Max transcript length in characters. */
  limit: number;
  /**
   * Cursor column inside the last (unterminated) line. The transcript trims
   * trailing spaces for display, so the real column has to survive separately:
   * zsh writes the prompt, then the echoed command continues at that column.
   */
  column: number;
}

export const TERMINAL_BUFFER_LIMIT = 120_000;

/* eslint-disable no-control-regex -- This file exists to match control
   characters: ESC (0x1b), BEL (0x07) and the 0x00–0x1f range *are* the ANSI
   grammar. Excluding them from the regexes would defeat the parser. */

/* ---------------------------------------------------------------------- ANSI */

const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ESC_CHARSET = /\u001b[()][0-9A-Za-z]/g;
const ESC_SINGLE = /\u001b[@-Z\\-_]/g;
// `\b` is kept: it is applied as a cursor move with `\r` (see applyLineRewrites),
// so a shell echo that erases a character does not leave it doubled.
const CONTROL = /[\u0000-\u0007\u000b\u000c\u000e-\u001f\u007f]/g;

/** Remove colour/OSC/control sequences; keeps `\n`, `\r` and tabs. */
export function stripAnsi(input: string): string {
  return input
    .replace(OSC, '')
    .replace(CSI, '')
    .replace(ESC_CHARSET, '')
    .replace(ESC_SINGLE, '')
    .replace(CONTROL, '');
}

/** Trailing incomplete OSC (`ESC ] …` with no terminator yet). */
const PARTIAL_OSC = /\u001b\][^\u0007]*$/;
/** Trailing incomplete CSI (`ESC` or `ESC [` + params with no final byte). */
const PARTIAL_CSI = /\u001b(?:\[[0-?]*[ -/]*)?$/;

interface Replay {
  text: string;
  /** Cursor column after the replay, inside the last line. */
  column: number;
}

/**
 * Replay `\r` / `\b` inside one line the way a terminal does: `\r` returns to
 * column 0, `\b` moves back one cell, and characters overwrite what is already
 * drawn (a shorter rewrite leaves the tail, like a real screen). Line wrapping
 * is not modelled.
 */
function replayLine(line: string): Replay {
  if (!line.includes('\r') && !line.includes('\b')) {
    return { text: line, column: line.length };
  }
  const out: string[] = [];
  let column = 0;
  for (const ch of line) {
    if (ch === '\r') {
      column = 0;
      continue;
    }
    if (ch === '\b') {
      if (column > 0) column -= 1;
      continue;
    }
    out[column] = ch;
    column += 1;
  }
  return { text: out.join(''), column };
}

/** Replay every line; each line starts at column 0 (no line wrapping model). */
function replay(text: string): Replay {
  if (!text.includes('\r') && !text.includes('\b') && !text.includes('\n')) {
    return { text, column: text.length };
  }
  const lines = text.split('\n');
  let column = 0;
  const out = lines.map((line) => {
    const result = replayLine(line);
    column = result.column;
    return result.text;
  });
  return { text: out.join('\n'), column };
}

/**
 * Drop trailing spaces/tabs. zsh's PROMPT_SP writes `%` + a screenful of spaces
 * before every prompt, and `ls` pads columns with tabs: keeping that padding
 * would make a phone-width transcript wrap at odd places for no visual gain.
 */
function trimLineEnds(text: string): string {
  return text.replace(/[ \t]+$/gm, '');
}

function trimToLimit(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.length - limit;
  const newline = text.indexOf('\n', cut);
  // No newline left in the window: keep the tail rather than an empty screen.
  return newline === -1 ? text.slice(cut) : text.slice(newline + 1);
}

/* --------------------------------------------------------------------- state */

export function createTerminalBuffer(limit = TERMINAL_BUFFER_LIMIT): TerminalBuffer {
  return { text: '', pending: '', limit, column: 0 };
}

/**
 * Append one PTY chunk.
 *
 * Only the last (possibly rewritten) line is re-processed, so a long transcript
 * does not make every keypress quadratic.
 */
export function feedTerminal(buffer: TerminalBuffer, chunk: string): TerminalBuffer {
  if (!chunk) return buffer;
  const joined = buffer.pending + chunk;

  // Hold back an escape sequence that the PTY split across reads.
  const partialOsc = PARTIAL_OSC.exec(joined);
  const partial = partialOsc ? partialOsc[0] : (PARTIAL_CSI.exec(joined)?.[0] ?? '');
  const body = partial ? joined.slice(0, joined.length - partial.length) : joined;

  const clean = stripAnsi(body);
  const lastNewline = buffer.text.lastIndexOf('\n');
  const head = buffer.text.slice(0, lastNewline + 1);
  const tail = buffer.text.slice(lastNewline + 1);
  // The display trims trailing spaces, so re-create the cursor's padding before
  // replaying the next chunk at the right column.
  const padding = buffer.column > tail.length ? ' '.repeat(buffer.column - tail.length) : '';
  const replayed = replay(tail + padding + clean);
  const text = trimLineEnds(trimToLimit(head + replayed.text, buffer.limit));
  return {
    text,
    pending: partial,
    limit: buffer.limit,
    column: Math.min(replayed.column, buffer.limit),
  };
}
