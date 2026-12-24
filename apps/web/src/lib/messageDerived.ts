/**
 * Per-message derived values (`copyText`, `hasMedia`) behind a structural key.
 *
 * 2026-12-24: `ChatView` renders 1k+ `MessageRow`s; every store write re-ran
 * each row's selectors, walking all its parts through `messageCopyAction` and
 * `isMediaPart` even when nothing in that row had changed. The store replaces
 * part objects immutably (`partById[ id ] = { ...part, text: next }`), so a
 * `WeakMap<Part, number>` identity version is enough to tell whether a row
 * actually changed. `messagePartsKey()` is that structural key (same pattern
 * as `reasoningStructureKey` / `reasoningSteps` in ChatView); `deriveMessageParts()`
 * is only called when the key moves.
 *
 * Pure (no React / store): `scripts/message-derived.test.mjs` drives it.
 */

import { messageCopyAction } from './copySource';
import { isMediaPart } from './media';
import type { Part } from './types';

const partVersions = new WeakMap<object, number>();
let nextPartVersion = 1;

/** Stable identity version for one part object (0 for a missing part). */
export function partVersionOf(part: object | null | undefined): number {
  if (!part) return 0;
  let version = partVersions.get(part);
  if (version === undefined) {
    version = nextPartVersion += 1;
    partVersions.set(part, version);
  }
  return version;
}

/**
 * Structural key of a message's parts: message id + each part id/type plus the
 * identity version of its current part object. Two store writes that leave a
 * row's parts untouched produce the same key (the memo keeps its result).
 */
export function messagePartsKey(
  messageId: string,
  partIds: readonly string[],
  partById: Record<string, Part | undefined>,
): string {
  let key = messageId;
  for (const partId of partIds) {
    const part = partById[partId];
    key += `|${partId}:${part?.type ?? '-'}:${partVersionOf(part)}`;
  }
  return key;
}

export interface MessageDerivedParts {
  /** Raw text parts joined (copy payload), or `null` for tool/reasoning-only rows. */
  copyText: string | null;
  /** Whether any part is a generated media artifact. */
  hasMedia: boolean;
}

/** Derive the copy payload + media flag for one message's parts. */
export function deriveMessageParts(
  partIds: readonly string[],
  partById: Record<string, Part | undefined>,
): MessageDerivedParts {
  const parts = partIds.map((partId) => partById[partId]);
  return {
    copyText: messageCopyAction(parts),
    hasMedia: parts.some((part) => isMediaPart(part ?? null)),
  };
}
