/**
 * Compile-only check for `client.search()` (run by `npm test` through
 * `tsc --noEmit -p tsconfig.types.json`).
 *
 * Nothing here executes: `tsc` proves the published signature and the
 * `SearchResult` shape — `cursor` / `restarted` / `degradedReason` are
 * **optional** (a service that predates them still type-checks), while the
 * contract's four hit fields are required.
 */

import { NiniApiError, NiniClient } from '../src/index.js';
import type { SearchHit, SearchOptions, SearchResult } from '../src/index.js';

export async function usage(client: NiniClient, q: string, opts: SearchOptions): Promise<void> {
  // `search(q)` alone is enough: limit/cursor are optional.
  const first: SearchResult = await client.search(q);
  // Each optional field must be readable without a presence check…
  const cursor: string | null | undefined = first.cursor;
  const restarted: boolean | undefined = first.restarted;
  const degradedReason: string | undefined = first.degradedReason;
  // …and the required ones must not be optional.
  const hasMore: boolean = first.hasMore;
  const degraded: boolean = first.degraded;
  const hits: SearchHit[] = first.items;
  const hit: SearchHit = hits[0];
  const score: number = hit.score;

  await client.search(q, { limit: 25 });
  await client.search(q, opts, { cache: false });
  if (first.cursor) await client.search(q, { cursor: first.cursor });

  // The error type is the SDK's own, so callers can branch on `code`.
  const error = new NiniApiError(400, 'invalid_query', 'empty');
  const code: string = error.code;

  void [cursor, restarted, degradedReason, hasMore, degraded, hits, score, code];
}

// A hit must carry the whole contract shape, not a partial one.
// @ts-expect-error `messageId` / `snippet` / `score` are required
export const partialHit: SearchHit = { sessionId: 'ses_1' };

/* --------------------------------------------------------------------------
 * Compile-only check for T673's federated search surface (stage B): the
 * single-store `searchRecent` wire type and the client-side merge layer.
 * ------------------------------------------------------------------------ */

import {
  decodeCursor,
  encodeCursor,
  federatedSearch,
  mergePage,
  parseInstant,
  searchRecentSupport,
} from '../src/index.js';
import type {
  FederatedCursor,
  FederatedHost,
  FederatedPage,
  SearchRecentPage,
  SearchRecentQuery,
  SearchRecentSupport,
} from '../src/index.js';

export async function recentUsage(client: NiniClient, q: string): Promise<SearchRecentPage> {
  // `q` + `limit` only; the anchor pair is optional and only travels together.
  const page: SearchRecentPage = await client.searchRecent({ q, limit: 20 });
  const more: boolean = page.hasMore;
  const nextT: string | null = page.next ? page.next.t : null;
  await client.searchRecent({ q, limit: 20, beforeT: page.next?.t, beforeMessageId: page.next?.messageId });
  void [more, nextT];
  return page;
}

export async function federatedUsage(
  hosts: FederatedHost[],
  cursor: string | null,
): Promise<FederatedPage> {
  const merged: FederatedPage = await federatedSearch(hosts, 'deploy', { limit: 20, cursor });
  const first: string | undefined = merged.items[0]?.messageId;
  const next: string | null = merged.cursor;
  const state: FederatedCursor | null = cursor ? decodeCursor(cursor).cursor : null;
  const encoded: string = state ? encodeCursor(state) : '';
  // `mergePage` is pure: given a prior state and one round of host pages it
  // returns the next page plus the state to persist.
  const folded = mergePage(state, [], { q: 'deploy', limit: 20, hosts: hosts.map((h) => h.hostId) });
  const cut: string | null = folded.state.cut ? folded.state.cut.t : null;
  const instant: number | null = parseInstant(merged.items[0]?.createdAt ?? '');
  void [first, next, encoded, cut, instant];
  return merged;
}

export const recentQuery: SearchRecentQuery = { q: 'deploy', limit: 20, beforeT: null, beforeMessageId: null };
// @ts-expect-error `q` is required
export const emptyRecent: SearchRecentQuery = { limit: 20 };

/**
 * Compile-only check for T689: `/api/info` (any payload, including a 0.5 body
 * with no `search` object) maps onto the three-valued host flags without a
 * presence check at the call site.
 */
export function supportUsage(info: unknown, hosts: FederatedHost[]): FederatedHost[] {
  const support: SearchRecentSupport = searchRecentSupport(info);
  const supported: boolean | undefined = support.supported;
  const pageable: boolean | undefined = support.pageable;
  void [supported, pageable];
  return hosts.map((host) => ({ ...host, ...support }));
}
