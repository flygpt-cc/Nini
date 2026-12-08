/**
 * Composer trigger detection for the mobile app (pure text math, no React).
 *
 * Same rules as the web console (`apps/web/src/lib/composerTrigger.ts`), kept in
 * a dependency-free module so the unit test can compile and import it with the
 * workspace `tsc`:
 *
 *  - `/` fires at the start of the input or after whitespace and its query may
 *    not contain whitespace;
 *  - `@` fires the same way and keeps working across path segments (`@src/co`);
 *  - a later `@` owns the menu; replacement is computed around the *caret*.
 */

export type TriggerKind = 'slash' | 'at';

export interface Trigger {
  kind: TriggerKind;
  /** Index of the `/` or `@`. */
  start: number;
  /** Text typed after the trigger character, up to the caret. */
  query: string;
}

function isWhitespace(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char);
}

/** The live trigger at `caret`, or `null`. */
export function findTrigger(text: string, caret?: number): Trigger | null {
  const end = Math.max(0, Math.min(caret ?? text.length, text.length));
  let index = end - 1;
  while (index >= 0) {
    const char = text[index];
    if (isWhitespace(char)) return null;
    const before = index === 0 ? undefined : text[index - 1];
    if (char === '@') {
      if (!isWhitespace(before)) return null; // an e-mail address, not a token
      return { kind: 'at', start: index, query: text.slice(index + 1, end) };
    }
    if (char === '/' && isWhitespace(before)) {
      return { kind: 'slash', start: index, query: text.slice(index + 1, end) };
    }
    index -= 1;
  }
  return null;
}

export interface Replacement {
  text: string;
  caret: number;
}

/** Replace `[trigger.start, caret)` with `insert`. */
export function applyCompletion(
  text: string,
  caret: number,
  trigger: Trigger,
  insert: string,
): Replacement {
  const end = Math.max(trigger.start, Math.min(caret, text.length));
  return {
    text: `${text.slice(0, trigger.start)}${insert}${text.slice(end)}`,
    caret: trigger.start + insert.length,
  };
}

/** `@path` for files, `@dir/` for directories (which keeps the menu open). */
export function fileInsertion(path: string, kind: 'file' | 'dir', atStart: boolean): string {
  // A directory always ends with `/` and never with a space: the slash keeps the
  // `@` token live so the menu re-opens on the next segment.
  if (kind === 'dir') return `@${path}/`;
  const body = `@${path}`;
  return atStart ? `${body} ` : body;
}

/** Subsequence fuzzy score; `null` = no match. */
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

export interface MobileCommand {
  id: string;
  insert: string;
  /** i18n key (copy lives in `src/i18n.ts`, never inline here). */
  descriptionKey: string;
}

/**
 * The mobile command set — same ids/order as the web console, so one mental
 * model covers all three clients. `@` stays the primary affordance on a phone;
 * the commands exist so `/` behaves instead of silently doing nothing.
 */
export const COMMANDS: MobileCommand[] = [
  { id: 'new', insert: '/new', descriptionKey: 'cmd.new.desc' },
  { id: 'sessions', insert: '/sessions', descriptionKey: 'cmd.sessions.desc' },
  { id: 'model', insert: '/model', descriptionKey: 'cmd.model.desc' },
  { id: 'stop', insert: '/stop', descriptionKey: 'cmd.stop.desc' },
  { id: 'compact', insert: '/compact', descriptionKey: 'cmd.compact.desc' },
  { id: 'files', insert: '/files', descriptionKey: 'cmd.files.desc' },
  { id: 'terminal', insert: '/terminal', descriptionKey: 'cmd.terminal.desc' },
  { id: 'mcp', insert: '/mcp', descriptionKey: 'cmd.mcp.desc' },
  { id: 'import', insert: '/import', descriptionKey: 'cmd.import.desc' },
  { id: 'clear', insert: '/clear', descriptionKey: 'cmd.clear.desc' },
  { id: 'help', insert: '/help', descriptionKey: 'cmd.help.desc' },
];

export function filterCommands(query: string): MobileCommand[] {
  return COMMANDS.map((command) => ({ command, score: fuzzyScore(query, command.id) }))
    .filter((entry) => entry.score !== null)
    .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
    .map((entry) => entry.command);
}
