/**
 * Copying text out of the console, with an answer the caller can trust.
 *
 * `navigator.clipboard.writeText` is the good path, but it only exists in a
 * **secure context** (`https://` or `localhost`). The console is routinely opened
 * over plain http on a LAN address (`http://192.168.1.20:4096`), where the API is
 * either missing or rejects with `NotAllowedError` — so it must never be the only
 * channel. The fallback is the pre-async path every browser still supports: an
 * off-screen `<textarea>`, `select()`, `document.execCommand('copy')`.
 *
 * Only when **both** fail does `copyText` return `false`, and only then does the
 * console say 「复制失败」. Success/failure is what the toast reports, so a silent
 * no-op is never possible.
 *
 * `charCount` counts what the user thinks of as characters (code points, not
 * UTF-8 bytes): `你好` is 2, `👍` is 1 even though it is 4 bytes and 2 UTF-16
 * units.
 *
 * Dependency-light on purpose (`i18n.ts` only) so a plain node test can import
 * it through `scripts/lib/compile-ts.mjs` and stub `navigator` / `document`.
 */

import { t } from './i18n';

export interface CopyToast {
  kind: 'success' | 'error';
  text: string;
}

/** User-visible length: code points, so a CJK glyph and an emoji each count 1. */
export function charCount(text: string): number {
  return Array.from(text).length;
}

/** The toast for an outcome; kept pure so the copy can be asserted without a DOM. */
export function copyToast(ok: boolean, text: string): CopyToast {
  return ok
    ? { kind: 'success', text: t('chat.copy.done', { n: charCount(text) }) }
    : { kind: 'error', text: t('chat.copy.failed') };
}

/** `textarea + execCommand` — the non-secure-context path. */
function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const body = document.body;
  if (!body || typeof document.execCommand !== 'function') return false;

  const area = document.createElement('textarea');
  // Off-screen but still focusable/selectable: iOS Safari refuses to copy from
  // `display:none` or `visibility:hidden` nodes.
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.width = '1px';
  area.style.height = '1px';
  area.style.padding = '0';
  area.style.border = 'none';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';

  try {
    body.appendChild(area);
    area.focus();
    area.select();
    // A second `select()` spelled with an explicit range: some iOS versions
    // ignore the plain one for a readonly textarea.
    area.setSelectionRange?.(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

/**
 * Clipboard write, async API first then the `execCommand` ladder.
 *
 * Returns `true` only when a channel reported success. An empty string is a
 * no-op (`false`) — callers already hide the action for a block with no body.
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  const clipboard =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { clipboard?: Clipboard }).clipboard
      : undefined;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Insecure context / permission denied: fall through to `execCommand`.
    }
  }
  return legacyCopy(text);
}

/** Copy + the toast the user should see (success carries the character count). */
export async function copyWithFeedback(text: string): Promise<CopyToast> {
  return copyToast(await copyText(text), text);
}
