/**
 * The QR hand-off between two phones — `nini://pair?v=1&r=…&c=…&m=…` (T826).
 *
 * A shows a code, B scans it. The QR is only a *transport* for three things B
 * would otherwise type: the relay URL, the code, and the machine id. It is not
 * a credential of its own — the code inside it is (§49.1: the code **is** the
 * credential), which is why the payload carries nothing else and why A shows
 * it once, expires it, and mints it `single_use`.
 *
 * Three rules are pinned here so no screen re-derives them:
 *
 *   1. **`v=1` is checked, never assumed.** A payload without a version, or
 *      with `v=2`, is an *error* with its own copy — a newer A must not be read
 *      as an old one (silently ignoring a field that means "this code has an
 *      extra constraint" is how a security property gets dropped by a client).
 *   2. **The code's canonical form is decided here.** 10 Crockford Base32
 *      chars (`CODE_CHARS = 10`, `33^0…` — see `nini_relay/pairing.py`), with
 *      `I`/`L` folded to `1`, `O` to `0`, dashes and whitespace dropped,
 *      uppercase. The legacy v1.2 relay still mints **6 digits**
 *      (`nini_service.relay._legacy_pair`), so both lengths are accepted —
 *      never assume ten.
 *   3. **Hand-parsed, not `URL`.** React Native's `URL` has no working
 *      `searchParams` (and the polyfill differs from node), so a payload that
 *      parses in a test cannot be trusted to parse on the phone. A 30-line
 *      query parser is the same code on both.
 *
 * Dependency-free (no React, no storage) so `scripts/pairing-link.test.mjs`
 * compiles this file alone with `tsc` and drives it with plain strings. A test
 * that imports it is also the proof that nothing here touches storage or a
 * logger.
 */

/** `nini://` — the scheme the OS must hand to the app. */
export const PAIR_SCHEME = 'nini';
/** The only host this module understands: `nini://pair?...`. */
export const PAIR_HOST = 'pair';
/** The only payload version this build can honour. */
export const PAIR_VERSION = '1';

/** Crockford Base32, minus the letters never emitted (I, L, O, U). */
const CROCKFORD_10 = /^[0-9A-HJKMNP-TV-Z]{10}$/;
/** The v1.2 relay's own shape: `_legacy_pair` returns `str(body["code"])`. */
const LEGACY_6 = /^[0-9]{6}$/;
const RELAY_URL = /^(wss?|https?):\/\/[^\s/?#]+/i;

/**
 * `I`/`L` → `1`, `O` → `0`, dashes and whitespace dropped, uppercase.
 *
 * A verbatim mirror of `nini_relay.pairing.normalize_pairing_code` (the two
 * apps cannot import each other). `scripts/pairing-link.test.mjs` pins the same
 * samples as `apps/nini-service/tests/test_pairing_service.py`, so a drift
 * becomes a failing test instead of a pairing outage.
 */
export function normalizeCode(value: string): string {
  return value
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replace(/I/g, '1')
    .replace(/L/g, '1')
    .replace(/O/g, '0');
}

/** True for the canonical 10-char code **or** the legacy 6-digit one. */
export function isPairCode(value: string): boolean {
  const canonical = normalizeCode(value);
  return CROCKFORD_10.test(canonical) || LEGACY_6.test(canonical);
}

/** `XXXXX-XXXXX` for humans; a legacy 6-digit code is shown as it is. */
export function formatCode(value: string): string {
  const canonical = normalizeCode(value);
  return CROCKFORD_10.test(canonical) ? `${canonical.slice(0, 5)}-${canonical.slice(5)}` : canonical;
}

export interface PairPayload {
  /** Relay B must dial (`wss://…` or `https://…`). */
  relayUrl: string;
  /** Canonical code (`XXXXX-XXXXX`-free): 10 Crockford chars or 6 digits. */
  code: string;
  /** The machine the code opens — shown as "you are connecting to …". */
  machineId: string;
}

export type PairLinkProblem =
  | 'not-a-pair-link'
  | 'unsupported-version'
  | 'missing-relay'
  | 'bad-relay'
  | 'missing-code'
  | 'bad-code'
  | 'missing-machine';

export type PairLinkResult =
  | { ok: true; payload: PairPayload }
  | { ok: false; reason: PairLinkProblem; detail: string };

/** One user-facing line per problem; the screen renders `t(PAIR_LINK_COPY[x])`. */
export const PAIR_LINK_COPY: Record<PairLinkProblem, string> = {
  'not-a-pair-link': 'mobile.scan.notPair',
  'unsupported-version': 'mobile.scan.unsupportedVersion',
  'missing-relay': 'mobile.scan.missingRelay',
  'bad-relay': 'mobile.scan.badRelay',
  'missing-code': 'mobile.scan.missingCode',
  'bad-code': 'mobile.scan.badCode',
  'missing-machine': 'mobile.scan.missingMachine',
};

/**
 * `nini://pair?v=1&r=<relay>&c=<code>&m=<machine>`.
 *
 * Values are `encodeURIComponent`-encoded (a relay URL is full of `:` and `/`).
 * The code is written **canonical** (uppercase, no dash): the dash is a display
 * convention and a scanner that keeps it would only have to strip it again.
 */
export function buildPairLink(input: PairPayload): string {
  const relayUrl = input.relayUrl.trim();
  const code = normalizeCode(input.code);
  const machineId = input.machineId.trim();
  return (
    `${PAIR_SCHEME}://${PAIR_HOST}?v=${PAIR_VERSION}` +
    `&r=${encodeURIComponent(relayUrl)}` +
    `&c=${encodeURIComponent(code)}` +
    `&m=${encodeURIComponent(machineId)}`
  );
}

/** `a=1&b=2` → `{a: '1', b: '2'}`; the first occurrence wins. */
function parseQuery(query: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const at = pair.indexOf('=');
    const key = at < 0 ? pair : pair.slice(0, at);
    const raw = at < 0 ? '' : pair.slice(at + 1);
    let value = raw;
    try {
      value = decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch {
      // A half-encoded payload is still worth reading: an invalid `%` escape
      // must not throw inside a scanner callback.
    }
    if (!map.has(key)) map.set(key, value);
  }
  return map;
}

/**
 * Read a scanned string, or say precisely why it cannot be read.
 *
 * `detail` is for the screen's second line (an unknown version number, the
 * malformed relay) and is never the code itself — a scan failure is not a place
 * to echo a credential.
 */
export function parsePairLink(text: string): PairLinkResult {
  const value = (text ?? '').trim();
  const at = value.indexOf('?');
  const head = (at < 0 ? value : value.slice(0, at)).replace(/\/+$/, '').toLowerCase();
  if (head !== `${PAIR_SCHEME}://${PAIR_HOST}`) {
    return { ok: false, reason: 'not-a-pair-link', detail: '' };
  }
  const query = parseQuery(at < 0 ? '' : value.slice(at + 1));

  const version = (query.get('v') ?? '').trim();
  if (version !== PAIR_VERSION) {
    // Not "treat a missing version as 1": a payload from a newer A may mean
    // something stricter by the same field, and guessing here would silently
    // downgrade it.
    return { ok: false, reason: 'unsupported-version', detail: version };
  }

  const relayUrl = (query.get('r') ?? '').trim();
  if (!relayUrl) return { ok: false, reason: 'missing-relay', detail: '' };
  if (!RELAY_URL.test(relayUrl)) return { ok: false, reason: 'bad-relay', detail: relayUrl };

  const code = (query.get('c') ?? '').trim();
  if (!code) return { ok: false, reason: 'missing-code', detail: '' };
  const canonical = normalizeCode(code);
  if (!isPairCode(canonical)) return { ok: false, reason: 'bad-code', detail: '' };

  const machineId = (query.get('m') ?? '').trim();
  if (!machineId) return { ok: false, reason: 'missing-machine', detail: '' };

  return { ok: true, payload: { relayUrl, code: canonical, machineId } };
}

/**
 * True when `text` is shaped like a `nini://pair` link at all.
 *
 * Lets a scanner ignore the shop's Wi-Fi QR in the same frame instead of
 * painting "这不是配对二维码" over it.
 */
export function looksLikePairLink(text: string): boolean {
  return (text ?? '').trim().toLowerCase().startsWith(`${PAIR_SCHEME}://${PAIR_HOST}`);
}
