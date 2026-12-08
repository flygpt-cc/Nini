/**
 * Minimal type shim for `diff@7`, which ships no declarations and has no
 * @types/diff installed (lockfile is frozen, so we cannot add one).
 * Only the functions the console actually uses are declared.
 */
declare module 'diff' {
  export interface Hunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
  }

  export interface ParsedDiff {
    oldFileName: string;
    newFileName: string;
    oldHeader?: string;
    newHeader?: string;
    hunks: Hunk[];
  }

  export interface PatchOptions {
    /** Lines of context around each hunk (jsdiff default: 3). */
    context?: number;
    /**
     * jsdiff's Myers walk is O(N·D); once this many ms elapse it gives up and
     * the patch function returns `undefined` instead of freezing the tab.
     */
    timeout?: number;
  }

  export function parsePatch(patch: string): ParsedDiff[];
  /** No options: jsdiff never abandons the walk, so the patch always exists. */
  export function createTwoFilesPatch(
    oldFileName: string,
    newFileName: string,
    oldStr: string,
    newStr: string,
    oldHeader?: string,
    newHeader?: string,
  ): string;
  /** With a `timeout`, a truncated walk returns `undefined`. */
  export function createTwoFilesPatch(
    oldFileName: string,
    newFileName: string,
    oldStr: string,
    newStr: string,
    oldHeader: string | undefined,
    newHeader: string | undefined,
    options: PatchOptions,
  ): string | undefined;
}
