/**
 * Client search text — pure string functions (kernel layer, order −1).
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §4 (normalization / short queries), §13.4 (module placement), ADR-0052.
 *
 * This file is the **single** place that decides:
 *
 *   - what a query looks like after normalization (`normalizeSearchText`);
 *   - how short a query may be before an index can serve it (`minCharsFor`);
 *   - how a raw query is shaped for FTS (`classifyQuery`);
 *   - whether a query should go to the cross-session index, fall back to a
 *     session-scoped `LIKE`, or be refused (`shouldUseIndex`).
 *
 * It is deliberately in `kernel/` and not `domain/`: the indexer and the
 * reconciler are `infrastructure` (order 0), and if these functions lived in
 * `domain` (order 1) then infrastructure would depend **upward** onto domain —
 * the exact layering violation §13.4/§13.5 forbids. `kernel/` has order −1 and
 * no imports at all, so both domain and infrastructure may depend on it.
 *
 * Everything here is pure: no I/O, no platform branch, no clocks, no globals.
 * The same function runs on Node, Hermes and the browser.
 */

/** What an implementation can actually do, as it reports it (§6.2). */
export type SearchCapability = 'fts5' | 'linear' | 'none';

/** The FTS5 tokenizer a capability was probed with (§5.2 / §7). */
export type SearchTokenizer = 'trigram' | 'unicode61';

/** How a raw query is interpreted before it reaches the indexer (§4). */
export type QueryClass = 'all' | 'phrase' | 'prefix';

/** Where a query can be served (§4 table; `search` port §13.1). */
export type IndexDecision = 'index' | 'within-session-only' | 'unsupported';

/**
 * Zero-width / formatting characters that must not count toward a query's
 * length nor be glued into a trigram token: soft hyphen, ZWSP, ZWNJ, ZWJ, word
 * joiner, BOM, Mongolian vowel separator. A pasted UI string routinely carries
 * these (copy from a browser, an emoji picker, a rich-text editor).
 */
const ZERO_WIDTH = /[\u00AD\u200B-\u200D\u2060\uFEFF\u180E]/g;

/**
 * Normalize one piece of text (a query, or a document before indexing).
 *
 * Steps, in order:
 *
 *   1. **NFKC** — folds full-width/compatibility forms to canonical ones, so
 *      `ＡＢＣ` → `ABC`, `１２３` → `123`, `U+3000` (ideographic space, 表意空格) → ` `.
 *      This is what makes "全角 == 半角" true on both the write and read path.
 *   2. strip zero-width/formatting characters (`ZERO_WIDTH`).
 *   3. collapse every run of whitespace to a single ASCII space.
 *   4. trim leading/trailing whitespace.
 *
 * Case is **not** touched. The FTS5 `trigram` tokenizer and `LIKE` both fold
 * only ASCII case, so the query side and the index side must stay in lockstep:
 * folding here (e.g. `toLowerCase`) would make the two paths disagree — a query
 * that lower-cases but an index that does not would stop matching. Callers that
 * want case-insensitive matching must get it from the tokenizer/`LIKE`, never
 * from this function. (§4 "FTS5 trigram 与 LIKE 默认都只折叠 ASCII ⇒ 两条路径一致".)
 */
export function normalizeSearchText(input: string): string {
  return input
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Count user-perceived characters (code points), not UTF-16 code units. */
function charLength(text: string): number {
  return Array.from(text).length;
}

/**
 * The fewest characters a query needs for a given capability to serve it.
 *
 * Matches the §4 table and the §13.2 C3 assertion:
 *
 *   - `fts5` + `trigram`  → **3** (trigram indexes 3-character substrings; a
 *     1–2 char query cannot be a substring key);
 *   - `fts5` + `unicode61` → `Infinity` (unicode61 does not split CJK, so it
 *     cannot answer a substring query at all — the design only ships trigram);
 *   - `linear`            → **1** (a linear scan matches any non-empty text);
 *   - `none`              → `Infinity` (nothing can serve it).
 *
 * `Infinity` (rather than `null`) keeps the return type a plain `number`, so
 * callers can compare `length < minChars` without branching on availability.
 */
export function minCharsFor(
  capability: SearchCapability,
  tokenizer: SearchTokenizer = 'trigram',
): number {
  switch (capability) {
    case 'linear':
      return 1;
    case 'fts5':
      return tokenizer === 'trigram' ? 3 : Number.POSITIVE_INFINITY;
    case 'none':
    default:
      return Number.POSITIVE_INFINITY;
  }
}

/**
 * Classify a raw query into the shape FTS should be handed (§4).
 *
 * The design always wraps the query in quoted-phrase form before it reaches
 * FTS (`'"' + q.trim().replaceAll('"','""') + '"'`), but *before* that wrap the
 * caller must know what the user meant:
 *
 *   - `prefix` — the (trimmed) query ends with `*`: an FTS5 prefix query. A
 *     trailing star is the only place a bare `*` is meaningful; stripping it
 *     before FTS would silently widen the match to a full token.
 *   - `phrase` — the query contains a double quote: an explicit substring /
 *     phrase. This is also the **default for a single bare token**, including a
 *     short Chinese string (`登录`), because the design treats every query as a
 *     quoted phrase (§4).
 *   - `all` — a bare query with two or more whitespace-separated tokens: the
 *     implicit-AND default (`492` rows bare vs `44` quoted in §4's measurement).
 *     Each token must match.
 *
 * Empty input classifies as `phrase` (nothing to AND, nothing to prefix).
 */
export function classifyQuery(query: string): QueryClass {
  const trimmed = query.trim();
  // Trailing `*` (ignore trailing spaces already removed by trim).
  if (trimmed.endsWith('*')) return 'prefix';
  // An explicit quote forces a phrase/substring match.
  if (trimmed.includes('"')) return 'phrase';
  // Bare multi-token → implicit AND.
  if (/\s/.test(normalizeSearchText(trimmed))) return 'all';
  // Single token (incl. a short CJK string) → quoted phrase.
  return 'phrase';
}

/**
 * Decide where `query` should be routed for the given capability (§4 table).
 *
 *   - `unsupported`        — `capability === 'none'`, or the normalized query
 *     is empty: nothing can serve it.
 *   - `index`              — the normalized length is `>= minChars`: the
 *     cross-session index can answer it.
 *   - `within-session-only` — `1 <= length < minChars`: too short for the
 *     cross-session index, but a session-scoped `LIKE` may still answer it
 *     (§4's "只做会话内 LIKE"). The port, not this function, then decides
 *     whether the caller supplied a `sessionId` to scope it to.
 *
 * This does not touch the tokenizer: `fts5` is assumed `trigram` (the only
 * tokenizer the design ships). `linear` has `minChars === 1`, so it never
 * returns `within-session-only`.
 */
export function shouldUseIndex(query: string, capability: SearchCapability): IndexDecision {
  if (capability === 'none') return 'unsupported';
  const length = charLength(normalizeSearchText(query));
  if (length === 0) return 'unsupported';
  return length >= minCharsFor(capability) ? 'index' : 'within-session-only';
}
