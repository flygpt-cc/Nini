/**
 * T779 — identity editor dirty-guard decisions.
 *
 * The identity tab edits workspace files (`SOUL.md`, `USER.md`, …) through the
 * same editor. Before T779 switching tab, picking another file or leaving the
 * screen replaced the draft with no prompt, so unsaved text vanished silently.
 *
 * These helpers are pure so the "should I prompt / what does each choice do"
 * rules can be tested without a React Native renderer; `SettingsScreen` owns
 * only the Alert wiring and the async PUT.
 */

export type IdentityFiles = Record<string, string>;

/** The saved server copy of one file (`''` when the file is not in the map). */
export function identitySavedContent(
  files: IdentityFiles | null | undefined,
  file: string,
): string {
  if (!files) return '';
  const value = files[file];
  return typeof value === 'string' ? value : '';
}

/** Exact comparison — whitespace in an identity file is still content. */
export function isIdentityDirty(
  draft: string,
  files: IdentityFiles | null | undefined,
  file: string,
): boolean {
  return draft !== identitySavedContent(files, file);
}

export type IdentitySwitchTarget =
  | { kind: 'stay' }
  | { kind: 'confirm'; file: string }
  | { kind: 'switch'; file: string; draft: string };

/**
 * Picking another identity file: same file is a no-op, a dirty editor asks
 * first, a clean editor switches immediately to the other file's saved copy.
 */
export function identitySwitchTarget(input: {
  files: IdentityFiles | null | undefined;
  currentFile: string;
  nextFile: string;
  draft: string;
}): IdentitySwitchTarget {
  if (input.nextFile === input.currentFile) return { kind: 'stay' };
  if (isIdentityDirty(input.draft, input.files, input.currentFile)) {
    return { kind: 'confirm', file: input.nextFile };
  }
  return {
    kind: 'switch',
    file: input.nextFile,
    draft: identitySavedContent(input.files, input.nextFile),
  };
}

export type IdentityTabTarget<T extends string = string> =
  | { kind: 'stay' }
  | { kind: 'confirm'; tab: T }
  | { kind: 'switch'; tab: T };

/**
 * Section-tab press: only a dirty **identity** editor needs a prompt. Any tab
 * leaving another section (or arriving at one cleanly) switches immediately.
 */
export function identityTabTarget<T extends string>(input: {
  currentTab: T;
  nextTab: T;
  dirty: boolean;
}): IdentityTabTarget<T> {
  if (input.nextTab === input.currentTab) return { kind: 'stay' };
  if (input.currentTab === 'identity' && input.dirty) {
    return { kind: 'confirm', tab: input.nextTab };
  }
  return { kind: 'switch', tab: input.nextTab };
}

export type IdentityLeaveChoice = 'save' | 'discard' | 'cancel';

export interface IdentityLeaveOutcome {
  /** Attempt the PUT before navigating. */
  save: boolean;
  /** Navigate immediately (discard) without waiting for a save. */
  leave: boolean;
  /** Roll the editor back to the saved server copy. */
  draft: 'keep' | 'rollback';
}

/**
 * The three prompt choices:
 *   - save: keep the draft, PUT first, navigate only when it succeeded;
 *   - discard: roll the draft back to the saved copy, then navigate;
 *   - cancel: stay exactly as the user left it (dirty draft intact).
 */
export function identityLeaveOutcome(choice: IdentityLeaveChoice): IdentityLeaveOutcome {
  if (choice === 'save') return { save: true, leave: false, draft: 'keep' };
  if (choice === 'discard') return { save: false, leave: true, draft: 'rollback' };
  return { save: false, leave: false, draft: 'keep' };
}

/**
 * What a save attempt does to the editor: success clears dirty (the draft is
 * now the saved copy); failure keeps the draft and its dirty flag so the user
 * can retry without retyping.
 */
export function identityAfterSaveResult(input: {
  files: IdentityFiles | null | undefined;
  file: string;
  draft: string;
  ok: boolean;
}): { files: IdentityFiles; draft: string; dirty: boolean } {
  const current = input.files ?? {};
  if (!input.ok) {
    return {
      files: current,
      draft: input.draft,
      dirty: isIdentityDirty(input.draft, current, input.file),
    };
  }
  const files = { ...current, [input.file]: input.draft };
  return { files, draft: input.draft, dirty: false };
}
