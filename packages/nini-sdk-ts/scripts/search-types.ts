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
