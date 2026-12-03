/**
 * Line-oriented input for the PTY screen (pure, unit-tested).
 *
 * The phone sends a line at a time instead of doing per-keystroke input:
 * `onSubmitEditing` → the draft plus `\n`, then the draft clears. The Ctrl+C
 * button writes the terminal interrupt byte, so a stuck foreground job can be
 * stopped without a physical keyboard.
 */

/** ASCII ETX — what `Ctrl+C` puts on a PTY. */
export const CTRL_C = '\u0003';

export interface LineSubmission {
  /** Bytes to write to the PTY (draft + newline). */
  payload: string;
  /** Draft state after submitting (always empty; the PTY echoes it). */
  next: string;
}

/** Submit a draft: empty input stays empty and writes nothing. */
export function submitLine(text: string): LineSubmission {
  if (text.length === 0) return { payload: '', next: '' };
  return { payload: `${text}\n`, next: '' };
}
