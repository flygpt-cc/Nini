/**
 * Message author badge rules (T817, contract §44) — pure, dependency-free.
 *
 * `message.author` says who sent a user turn: the host, a paired guest (with a
 * snapshot `label` and stable pairing `id`), or `unknown`. It is **for humans
 * only** — nothing here is ever sent to the model (`lib/steer.ts#buildPromptBody`
 * builds the fixed prompt body; test `scripts/message-author.test.mjs` pins it).
 *
 * Visible-badge rules (identical on web and mobile):
 *
 *   - `guest`        → 「label · 发送人」 above the bubble, hue from the pairing id;
 *   - `host`         → no badge (the owner needs no label);
 *   - `unknown`      → no badge, **unless** this is a user row in a session that
 *                      really has guest messages — then 「未知 · 发送人」 so an
 *                      unattributable speaker is not silently read as the host;
 *   - `author` absent → an old daemon: no badge at all (not even unknown);
 *   - assistant rows  → never carry a sender badge.
 *
 * Hues come from a fixed palette so two pairings in one session are told apart;
 * truncation keeps a 12-character label readable while `fullLabel` feeds the
 * tooltip / accessibility label 「由 X 发送」.
 */

import type { MessageAuthor } from './types';

/** Longest label rendered inline before the ellipsis. */
export const AUTHOR_LABEL_MAX = 12;

/** Fixed hue palette (not random): the pairing id hashes into this list. */
export const AUTHOR_HUES: readonly number[] = [210, 28, 150, 280, 338, 190, 52, 118];

/** Tolerant parse of `message.author`; absent or malformed → `undefined`. */
export function parseMessageAuthor(raw: unknown): MessageAuthor | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const kind = value.kind;
  if (kind === 'host') return { kind: 'host' };
  if (kind === 'unknown') return { kind: 'unknown' };
  if (kind !== 'guest') return undefined;
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : undefined;
  const label =
    typeof value.label === 'string' && value.label.trim() ? value.label.trim() : undefined;
  return {
    kind: 'guest',
    ...(id ? { id } : {}),
    ...(label ? { label } : {}),
  };
}

/** Deterministic FNV-1a hash → a hue from the fixed palette. */
export function authorHue(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return AUTHOR_HUES[hash % AUTHOR_HUES.length]!;
}

/** Trim + truncate labels over `AUTHOR_LABEL_MAX` code points with an ellipsis. */
export function truncateAuthorLabel(label: string, max = AUTHOR_LABEL_MAX): string {
  const trimmed = label.trim();
  const chars = [...trimmed];
  if (chars.length <= max) return trimmed;
  return `${chars.slice(0, max).join('')}…`;
}

/** Does this session contain at least one user message authored by a guest? */
export function sessionHasGuestAuthor(
  messages: ReadonlyArray<{ role: string; author?: MessageAuthor | null }>,
): boolean {
  return messages.some(
    (message) => message.role === 'user' && message.author?.kind === 'guest',
  );
}

export interface AuthorBadgeInput {
  role: string;
  author?: MessageAuthor | null;
  sessionHasGuest: boolean;
  /** Localized fallback for a guest whose snapshot has no label (`访客` / `Guest`). */
  fallbackGuest: string;
  /** Localized word for the unattributable speaker (`未知` / `Unknown`). */
  fallbackUnknown: string;
}

export interface AuthorBadge {
  kind: 'guest' | 'unknown';
  /** Full name — tooltip / accessibility label 「由 X 发送」. */
  fullLabel: string;
  /** Inline label, truncated past 12 characters. */
  shortLabel: string;
  /** Hue from {@link AUTHOR_HUES}; `null` for the neutral unknown badge. */
  hue: number | null;
}

/** The badge a message row should draw, or `null` for no badge. */
export function authorBadgeOf(input: AuthorBadgeInput): AuthorBadge | null {
  if (input.role !== 'user') return null;
  const author = parseMessageAuthor(input.author);
  if (!author) return null; // legacy daemon (no field) or malformed
  if (author.kind === 'host') return null;
  if (author.kind === 'unknown') {
    if (!input.sessionHasGuest) return null;
    const fullLabel = input.fallbackUnknown;
    return {
      kind: 'unknown',
      fullLabel,
      shortLabel: truncateAuthorLabel(fullLabel),
      hue: null,
    };
  }
  const fullLabel = author.label?.trim() || input.fallbackGuest;
  return {
    kind: 'guest',
    fullLabel,
    shortLabel: truncateAuthorLabel(fullLabel),
    hue: authorHue(author.id ?? author.label ?? ''),
  };
}
