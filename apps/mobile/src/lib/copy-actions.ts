/**
 * The one call a copy button makes: write the raw text, then say what happened.
 *
 * Feedback is not optional. Tapping a copy button has no other visible effect,
 * so a silent failure is indistinguishable from a broken button — worse, it
 * leaves the user about to paste something stale. Hence: success → `已复制 · N 字`
 * (counted on what was actually written), failure → `复制失败，请再试一次`.
 */

import { copyText } from './clipboard';
import { charCount, copyDoneNotice, copyFailedNotice, normalizeCopy } from './copy';
import { showToast } from './toast';

/**
 * Copy `raw` (a message body or a code block body) and toast the outcome.
 * Returns `true` only when something was really written to the clipboard.
 */
export async function copyWithToast(raw: string | null | undefined): Promise<boolean> {
  const body = normalizeCopy(raw);
  const ok = body.length > 0 && (await copyText(body));
  showToast(ok ? copyDoneNotice(charCount(body)) : copyFailedNotice());
  return ok;
}
