/**
 * Share preview model — the pure half of the mobile 「分享预览」 screen.
 *
 * After `POST /api/share` the phone used to pop a native Alert carrying only the
 * URL. It now opens a preview page (a shell screen) that shows what the
 * recipient will see, with one action in the top-right: the system share sheet
 * (`Share.share`), which is where WeChat / copy / AirDrop live.
 *
 * The share sheet content is built **per platform** (`shareContentForPlatform`)
 * because React Native 0.88's `Share.share` is not symmetric:
 *
 *   * iOS keeps `content.url` as an `NSURL` activity item and silently drops
 *     `content.title` (`Share.js` → `RCTActionSheetManager.mm`:
 *     `showShareActionSheetWithOptions` reads only `message` / `url` / `subject`).
 *     Handing it `{ title, message: url }` therefore shared a bare URL *string*
 *     — WeChat / the system sheet saw plain text, not a link, so the card had
 *     no title / description / thumbnail. iOS must get `url` (and **no**
 *     `message`, otherwise the items array holds an NSString *plus* an NSURL and
 *     WeChat treats it as text again); the subject rides in `ShareOptions`.
 *     WeChat then builds the link card from the page's Open Graph tags
 *     (`og:title` / `og:description` / `og:image`, see `share_api.py`).
 *   * Android ignores `url` and only reads `title` + `message` (`ShareModule`),
 *     so the URL stays in `message`.
 *
 * The preview body is rebuilt with the daemon's own rules
 * (`apps/nini-service/nini_service/share_api.py`):
 *
 *   * only `text` parts, concatenated with no separator (`Message.text()`);
 *   * clipped to `SHARE_MAX_TEXT_BYTES` (512 KiB) of UTF-8, reporting `truncated`;
 *   * the title is whatever `POST /api/share` answered (`link.title`).
 *
 * Pure module: no React Native import (`../i18n` is pure too), so
 * `scripts/share-preview.test.mjs` compiles it with tsc and runs it in node.
 */

import type { ShareLink } from './link';

/** `SHARE_MAX_TEXT_BYTES` on the daemon side: 512 KiB of UTF-8. */
export const SHARE_PREVIEW_MAX_BYTES = 512 * 1024;

interface UnknownPart {
  type?: unknown;
  text?: unknown;
}

/** The slice of a message the preview reads; `MessageView` fits. */
export interface PreviewMessage {
  role?: unknown;
  created_at?: unknown;
  parts?: readonly UnknownPart[] | null;
}

export interface SharePreviewBody {
  text: string;
  /** `true` when the daemon would clip the body (the page prints a notice). */
  truncated: boolean;
}

function codePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** UTF-8 length of `text`, counted per code point (Hermes has no TextEncoder). */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) bytes += codePointBytes(char.codePointAt(0) ?? 0);
  return bytes;
}

/**
 * The message text the public page will carry, clipped to the daemon byte cap.
 *
 * Mirrors `share_api._fit_budget` + `Message.text()`: `text` parts only (a
 * reasoning / tool / file part never reaches the public page), joined with no
 * separator, and cut at the UTF-8 byte budget — a partial code point is never
 * emitted (`errors="ignore"` on the daemon side).
 */
export function sharePreviewBody(
  message: PreviewMessage | null | undefined,
  maxBytes: number = SHARE_PREVIEW_MAX_BYTES,
): SharePreviewBody {
  const parts = Array.isArray(message?.parts) ? (message?.parts ?? []) : [];
  let full = '';
  for (const part of parts) {
    if (part && part.type === 'text' && typeof part.text === 'string') full += part.text;
  }
  if (maxBytes <= 0) return { text: '', truncated: full.length > 0 };
  let text = '';
  let used = 0;
  for (const char of full) {
    const size = codePointBytes(char.codePointAt(0) ?? 0);
    if (used + size > maxBytes) return { text, truncated: true };
    text += char;
    used += size;
  }
  return { text, truncated: false };
}

/** `USER` / `ASSISTANT` — the page prints the role upper-cased (`.role` CSS). */
export function sharePreviewRole(message: PreviewMessage | null | undefined): string {
  const role = typeof message?.role === 'string' ? message.role.trim() : '';
  return role ? role.toUpperCase() : '';
}

/** The page title: the daemon's answer first, the caller's label as fallback. */
export function sharePreviewTitle(link: ShareLink, fallback = ''): string {
  const title = typeof link?.title === 'string' ? link.title.trim() : '';
  if (title) return title;
  return typeof fallback === 'string' ? fallback.trim() : '';
}

export interface SharePayload {
  title: string;
  /** The public page URL as a value (`NSURL` on iOS). */
  url: string;
  /** The same URL as text (what Android's `Share` consumes). */
  message: string;
}

/**
 * What the preview screen hands to the platform: title + URL (iOS) or
 * title + text (Android).
 *
 * `url` is what makes iOS / WeChat treat the share as a *link* and rebuild the
 * card from the page's own Open Graph tags (title / description / thumbnail the
 * share page already renders); `message` is what Android actually reads.
 */
export function sharePayload(link: ShareLink, fallbackTitle = ''): SharePayload {
  return { title: sharePreviewTitle(link, fallbackTitle), url: link.url, message: link.url };
}

/**
 * The `content` argument for `Share.share`, by platform.
 *
 *   * iOS  → `{ title, url, subject }`: `url` becomes an `NSURL` item; no
 *            `message`, or the sheet would also carry the URL as an NSString
 *            and WeChat falls back to plain text. `title` is ignored by RN on
 *            iOS (kept for symmetry / tests); the subject is passed separately
 *            through `shareOptionsForPlatform`.
 *   * else → `{ title, message }`: Android ignores `url` entirely.
 */
export type ShareContent =
  { title: string; url: string; subject: string } | { title: string; message: string };

export function shareContentForPlatform(payload: SharePayload, platform: string): ShareContent {
  if (platform === 'ios') {
    return { title: payload.title, url: payload.url, subject: payload.title };
  }
  return { title: payload.title, message: payload.message };
}

/**
 * The `options` argument for `Share.share` (iOS reads `subject` from here —
 * `ShareOptions.subject` — never from `content`), `undefined` elsewhere.
 */
export function shareOptionsForPlatform(
  content: ShareContent,
  platform: string,
): { subject?: string } | undefined {
  if (platform !== 'ios') return undefined;
  return { subject: content.title };
}
