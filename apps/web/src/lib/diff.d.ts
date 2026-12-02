/**
 * Minimal type shim for `diff@7`, which ships no declarations and has no
 * @types/diff installed (lockfile is frozen, so we cannot add one).
 * Only the two functions the console actually uses are declared.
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

  export function parsePatch(patch: string): ParsedDiff[];
  export function createTwoFilesPatch(
    oldFileName: string,
    newFileName: string,
    oldStr: string,
    newStr: string,
    oldHeader?: string,
    newHeader?: string,
  ): string;
}
