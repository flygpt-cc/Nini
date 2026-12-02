/**
 * Composer trigger detection: `/` commands and `@` file completion.
 *
 * Pure text math (no React, no DOM) so both the browser console and the node
 * test can use it. The composer keeps the panel open exactly when
 * `findTrigger(text, caret)` returns something, and closes it otherwise — the
 * "one source of truth" for the popup is this file.
 *
 * Rules (product spec, 2026-12-03):
 *  - `/` fires at the start of the input or after whitespace, and its query may
 *    not contain whitespace (typing a space closes the menu);
 *  - `@` fires at the start or after whitespace, and its query may not contain
 *    whitespace either — so a second `@` later in the text opens its own menu
 *    and replacing happens around the *caret*, not around the first `@`.
 */

export type TriggerKind = 'slash' | 'at';

export interface Trigger {
  kind: TriggerKind;
  /** Index of the `/` or `@` character. */
  start: number;
  /** Text typed after the trigger character, up to the caret. */
  query: string;
}

function isWhitespace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

/**
 * The active trigger for `text` at `caret`, or `null`.
 *
 * Scans backwards from the caret: the first whitespace stops the scan, the
 * first trigger character inside that run (if it is at the start of the input
 * or right after whitespace) wins.
 */
export function findTrigger(text: string, caret?: number): Trigger | null {
  const end = Math.max(0, Math.min(caret ?? text.length, text.length));
  let index = end - 1;
  while (index >= 0) {
    const char = text[index];
    if (isWhitespace(char)) return null;
    const before = index === 0 ? undefined : text[index - 1];
    if (char === '@') {
      if (!isWhitespace(before)) return null; // e.g. an e-mail address
      return { kind: 'at', start: index, query: text.slice(index + 1, end) };
    }
    if (char === '/' && isWhitespace(before)) {
      return { kind: 'slash', start: index, query: text.slice(index + 1, end) };
    }
    // Any other `/` is a path separator inside a word (`@src/co`, `a/b`): keep
    // scanning backwards, the owning `@` (or a word boundary) may be further left.
    index -= 1;
  }
  return null;
}

export interface Replacement {
  text: string;
  caret: number;
}

/** Replace `trigger.start … caret` with `insert`, returning the new draft. */
export function applyCompletion(
  text: string,
  caret: number,
  trigger: Trigger,
  insert: string,
): Replacement {
  const end = Math.max(trigger.start, Math.min(caret, text.length));
  const next = `${text.slice(0, trigger.start)}${insert}${text.slice(end)}`;
  return { text: next, caret: trigger.start + insert.length };
}

/**
 * Text for a file-completion pick: files are inserted as `@path`, directories as
 * `@path/` — and the trailing slash re-opens the menu (query `""`) so the user
 * keeps drilling down with exactly one more keystroke.
 */
export function fileInsertion(path: string, kind: 'file' | 'dir', atStart: boolean): string {
  // A directory always ends with `/` and never with a space: the slash keeps the
  // `@` token live so the menu re-opens on the next segment.
  if (kind === 'dir') return `@${path}/`;
  const body = `@${path}`;
  return atStart ? `${body} ` : body;
}

/** Subsequence fuzzy score (`null` = no match); the panel keeps the input order
 *  between equal scores so `/new` does not jump around while typing. */
export function fuzzyScore(query: string, text: string): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const haystack = text.toLowerCase();
  let position = 0;
  let score = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, position);
    if (found < 0) return null;
    score += found - position;
    position = found + 1;
  }
  return score;
}
