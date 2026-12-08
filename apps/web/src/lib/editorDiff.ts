/**
 * The editor's *local* diff: the draft against the content that is still on
 * disk. Everything here is pure and browser-free, so the console can render a
 * unified patch without asking the service — `GET /api/files/diff` answers a
 * different question (file vs git HEAD) and keeps its own tab.
 *
 * `createTwoFilesPatch` is already a dependency of the console (mock + preview
 * both use it), so the local patch is generated with the same engine the panel
 * parses, never a second renderer.
 */

import { createTwoFilesPatch } from 'diff';

export type EditorNotice = 'saved' | 'conflict' | 'failed' | null;

/** The four values a successful save rewrites; on a conflict they all stay put. */
export interface EditorState {
  content: string | null;
  draft: string;
  hash: string;
  notice: EditorNotice;
}

export interface DiffStat {
  added: number;
  removed: number;
}

export interface UnsavedDiffEntry {
  /** Copy keys the toolbar resolves through `t()`; kept here so the entry is data. */
  labelKey: 'file.unsaved';
  hintKey: 'file.unsavedHint';
  /** `''` when the patch was abandoned (see `timedOut`). */
  badge: string;
  patch: string;
  stat: DiffStat | null;
  /** The draft differs so much that a line diff was abandoned instead of hanging. */
  timedOut: boolean;
}

/**
 * jsdiff's Myers walk is O(N·D); a radical rewrite of a multi-MiB file can take
 * minutes, and the badge is recomputed on every keystroke. 200 ms leaves ample
 * room for normal source files (a few ms) and abandons the pathological case.
 */
export const LOCAL_DIFF_TIMEOUT_MS = 200;

const HEADER = /^(---|\+\+\+)/;

/** `content === null` (not loaded yet / load failed) never counts as "unsaved". */
export function hasUnsavedChanges(content: string | null, draft: string): boolean {
  return content !== null && draft !== content;
}

/**
 * A unified patch between the saved content and the draft. The headers say
 * `saved` / `unsaved` so the shared `<DiffView>` labels the file without the
 * caller passing anything extra. No changes → empty string.
 */
export function createUnsavedPatch(
  path: string,
  content: string,
  draft: string,
  timeout = LOCAL_DIFF_TIMEOUT_MS,
): string {
  if (content === draft) return '';
  return (
    createTwoFilesPatch(`a/${path}`, `b/${path}`, content, draft, 'saved', 'unsaved', {
      timeout,
    }) ?? ''
  );
}

/** Count body lines only: `---` / `+++` are headers, `@@` and `\` are not changes. */
export function diffStat(patch: string): DiffStat {
  let added = 0;
  let removed = 0;
  for (const line of patch.split('\n')) {
    if (HEADER.test(line)) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

/**
 * `+3 −1` (U+2212, matching the rest of the UI's arithmetic glyphs). A side with
 * no changes is dropped so a pure deletion reads `−4`, not `+0 −4`.
 */
export function diffBadge(stat: DiffStat): string {
  const parts: string[] = [];
  if (stat.added > 0) parts.push(`+${stat.added}`);
  if (stat.removed > 0) parts.push(`−${stat.removed}`);
  return parts.join(' ');
}

/**
 * `null` = no entry at all. The toolbar renders the button from this value, so
 * "entry absent" and "button absent" are the same fact, not two states to sync.
 */
export function unsavedDiffEntry(
  path: string,
  content: string | null,
  draft: string,
): UnsavedDiffEntry | null {
  if (!hasUnsavedChanges(content, draft)) return null;
  const patch = createUnsavedPatch(path, content as string, draft);
  if (patch === '') {
    // Not "no changes": the walk was abandoned, so there is no patch to show.
    return {
      labelKey: 'file.unsaved',
      hintKey: 'file.unsavedHint',
      badge: '',
      patch: '',
      stat: null,
      timedOut: true,
    };
  }
  const stat = diffStat(patch);
  return {
    labelKey: 'file.unsaved',
    hintKey: 'file.unsavedHint',
    badge: diffBadge(stat),
    patch,
    stat,
    timedOut: false,
  };
}

export type SaveOutcome = { ok: true; hash?: string } | { ok: false; conflict?: boolean };

/**
 * The single place a save response touches editor state.
 *
 *   • success: `content` becomes the draft (so the dirty flag clears), `hash`
 *     moves to the one the service returned, notice `saved`;
 *   • 409 conflict: every field survives — the user's draft is **not** replaced
 *     by the server's content, and the stale hash is kept so the next save can
 *     retry against the same expectation.
 */
export function applySaveOutcome(state: EditorState, outcome: SaveOutcome): EditorState {
  if (outcome.ok) {
    return {
      content: state.draft,
      draft: state.draft,
      hash: outcome.hash || state.hash,
      notice: 'saved',
    };
  }
  return { ...state, notice: outcome.conflict ? 'conflict' : 'failed' };
}

/** The console refuses to load a file above `maxBytes` (relay frame budget). */
export function fileTooLarge(bytes: number, maxBytes: number): boolean {
  return bytes > maxBytes;
}
