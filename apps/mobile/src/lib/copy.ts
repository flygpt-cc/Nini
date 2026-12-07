/**
 * What "copy" means, as pure data — the same rules on every surface.
 *
 * Two things can be copied, and each copies its **source text**:
 *
 *   - a whole message → every `text` part's raw text, joined by a blank line.
 *     An assistant part stays markdown (`**bold**`, fences and all): copying the
 *     *rendered* plain text would silently drop the syntax the user wants to
 *     paste somewhere else. Reasoning, files, tool summaries, delivery chips and
 *     the timestamp are not part of the body.
 *   - one code block → the block body only, never the ```lang fence nor the
 *     language label (pasting `ts` into a shell is never what was meant).
 *
 * Everything is trimmed first (leading/trailing whitespace is layout, not
 * content) and counted in **code points**, so 中文 and emoji both read as 1
 * character instead of 2.
 *
 * No React Native import here on purpose: `scripts/copy.test.mjs` compiles this
 * file with `tsc` and drives it in node.
 */

import { t } from '../i18n';

/**
 * A part as far as copying cares (structural, not the SDK's `Part`): importing
 * the wire type would drag `@nini/sdk-ts` into the node test and has no payoff.
 */
export interface CopyPart {
  type: string;
  text?: string | null;
}

/** The body that actually reaches the clipboard: the raw text, trimmed. */
export function normalizeCopy(text: string | null | undefined): string {
  return (text ?? '').trim();
}

/** Length in code points: 汉 = 1 字, an emoji (surrogate pair) = 1. */
export function charCount(text: string): number {
  return [...text].length;
}

/**
 * The whole message body, or `null` when there is nothing to copy.
 *
 * `null` is also the switch that hides the bubble's copy entry: a tool-only or
 * empty turn gets no button, because a button that copies nothing is a lie.
 */
export function messageCopyText(parts: readonly CopyPart[]): string | null {
  const body = parts
    .filter((part) => part.type === 'text')
    .map((part) => normalizeCopy(part.text))
    .filter((text) => text.length > 0)
    .join('\n\n');
  return body.length > 0 ? body : null;
}

/**
 * One code block's body. Takes the parsed block (not just its text) so the
 * rule "the language label is not copied" is expressed where the label lives.
 */
export function codeCopyText(block: { text: string; lang?: string }): string {
  return normalizeCopy(block.text);
}

/** `已复制 · N 字` / `Copied · N chars` — the only success feedback. */
export function copyDoneNotice(count: number): string {
  return t('copy.done', { count });
}

/** A tap that copies nothing must say so; silence reads as a broken button. */
export function copyFailedNotice(): string {
  return t('copy.failed');
}

/** Where a copy writes: `Clipboard.setString` today, `setStringAsync` tomorrow. */
export type ClipboardWriter = (text: string) => void | Promise<void>;

/**
 * Write `text` (trimmed) through `write`.
 *
 * `false` when there is nothing to copy, or when the writer throws / rejects —
 * the caller turns that into a readable notice instead of an exception. Kept
 * Promise-shaped so `expo-clipboard`'s async API drops in without touching a
 * single call site.
 */
export async function runCopy(
  text: string | null | undefined,
  write: ClipboardWriter,
): Promise<boolean> {
  const body = normalizeCopy(text);
  if (body.length === 0) return false;
  try {
    await write(body);
    return true;
  } catch {
    return false;
  }
}
