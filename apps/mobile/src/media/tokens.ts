/**
 * Media tokens for the phone (contract §41.8).
 *
 * The problem: `<Image>` / `expo-audio` / `expo-video` cannot send
 * `Authorization`, so the byte URL used to carry `?token=<the daemon bearer>`.
 * That put a machine-wide credential into a URL that ends up in cache keys, the
 * player's own logs and every proxy in between. `POST /api/files/raw/token`
 * mints the replacement: short-lived (300 s), scoped to one directory prefix,
 * and accepted **only** by `GET/HEAD /api/files/raw`.
 *
 * Dependency-free (no React, no react-native, no SDK import) so
 * `apps/mobile/scripts/media.test.mjs` compiles it with the workspace `tsc` and
 * drives it with a fake clock — including "the clip keeps playing after the old
 * token expired", the half of renewal that is easy to fake and hard to get right.
 */

import { safeMediaPath } from './url';

/** The route that mints a token (Bearer in the header, never in a URL). */
export const MEDIA_TOKEN_PATH = '/api/files/raw/token';

/** Renew this long before expiry (never more than half the remaining life). */
export const RENEW_LEAD_MS = 60_000;

/** Where a grant comes from when the daemon did not say (`expires_at` missing). */
export const MEDIA_TOKEN_TTL_MS = 300_000;

/** One issued grant. `expiresAt` is a local epoch-milliseconds value. */
export interface MediaGrant {
  token: string;
  prefix: string;
  expiresAt: number;
}

/** What the UI can say about a media URL. */
export type MediaAuthPhase = 'pending' | 'ready' | 'reauthorize';

/** Why a mint failed: re-authorized (401) or just unreachable. */
export type MintFailure = 'reauthorize' | 'network';

/** The file's directory (one token per directory), or its own name at the root. */
export function tokenScopeFor(path: string): string | null {
  const safe = safeMediaPath(path);
  if (!safe) return null;
  const slash = safe.lastIndexOf('/');
  return slash > 0 ? safe.slice(0, slash) : safe;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Total parser: anything that is not `{token, scope.prefix}` is `null`. */
export function parseMediaGrant(value: unknown, now: number): MediaGrant | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const token = text(record.token);
  const scope = record.scope;
  const prefix =
    scope && typeof scope === 'object' && !Array.isArray(scope)
      ? text((scope as Record<string, unknown>).prefix)
      : '';
  if (!token || !prefix) return null;
  const raw = record.expires_at;
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN;
  const expiresAt = Number.isFinite(parsed) ? parsed : now + MEDIA_TOKEN_TTL_MS;
  return { token, prefix, expiresAt };
}

/**
 * When this grant should be renewed: `expiresAt - min(60 s, remaining / 2)`.
 *
 * Computed **once** when the grant arrives (see `absorb`): recomputing it on
 * every check makes the deadline slide forward forever (40 s left → renew in
 * 20 s; 21 s left → renew in 10 s; …), so a long clip would never renew.
 */
export function renewAt(grant: MediaGrant, now: number): number {
  const remaining = Math.max(0, grant.expiresAt - now);
  const lead = Math.min(RENEW_LEAD_MS, Math.max(1_000, remaining / 2));
  return grant.expiresAt - lead;
}

/**
 * Grants by prefix. Renewal **adds** a token; it never revokes the old one
 * before its own expiry — that is what keeps a playing element uninterrupted.
 */
export class MediaTokenSession {
  private grants = new Map<string, MediaGrant>();
  private renewals = new Map<string, number>();
  private refused = new Set<string>();

  absorb(grant: MediaGrant, now: number): void {
    this.grants.set(grant.prefix, grant);
    this.renewals.set(grant.prefix, renewAt(grant, now));
    this.refused.delete(grant.prefix);
  }

  tokenFor(prefix: string, now: number): string | null {
    const grant = this.grants.get(prefix);
    if (!grant) return null;
    return grant.expiresAt > now ? grant.token : null;
  }

  grantFor(prefix: string): MediaGrant | null {
    return this.grants.get(prefix) ?? null;
  }

  needsMint(prefix: string, now: number): boolean {
    if (this.refused.has(prefix)) return true;
    if (!this.grants.has(prefix)) return true;
    const at = this.renewals.get(prefix);
    return at === undefined ? true : now >= at;
  }

  prune(now: number): void {
    for (const [prefix, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.grants.delete(prefix);
        this.renewals.delete(prefix);
      }
    }
  }

  nextRenewalAt(now: number): number | null {
    let next: number | null = null;
    for (const [prefix, grant] of this.grants) {
      if (grant.expiresAt <= now) continue;
      const at = this.renewals.get(prefix) ?? renewAt(grant, now);
      next = next === null ? at : Math.min(next, at);
    }
    return next;
  }

  refuse(prefix: string): void {
    this.refused.add(prefix);
  }

  clearRefusal(prefix: string): void {
    this.refused.delete(prefix);
  }

  isRefused(prefix: string): boolean {
    return this.refused.has(prefix);
  }

  /** The byte URL for `path`, or `null` when there is no usable token yet. */
  srcFor(baseUrl: string, path: string, now: number): string | null {
    const scope = tokenScopeFor(path);
    if (!scope) return null;
    const token = this.tokenFor(scope, now);
    if (!token) return null;
    const safe = safeMediaPath(path);
    if (!safe) return null;
    const base = (baseUrl ?? '').replace(/\/+$/, '');
    return `${base}/api/files/raw?path=${encodeURIComponent(safe)}&mt=${encodeURIComponent(token)}`;
  }
}

/**
 * The scopes that should be renewed **now**: renewal deadline passed
 * (`needsMint`) and not in the "cannot mint" refused state.
 *
 * T1024: a backgrounded iOS app has its JS timers frozen, so `renewAt` can pass
 * without anyone waking up; on `AppState` → `active` the app must measure once
 * with this same ruler and renew, instead of waiting for the next player
 * `error` to swap the URL. Pure function so the fake clock can pin it.
 */
export function dueRenewalScopes(
  session: MediaTokenSession,
  scopes: readonly (string | null)[],
  now: number,
): string[] {
  const wanted = [...new Set(scopes.filter((scope): scope is string => Boolean(scope)))];
  return wanted.filter((scope) => !session.isRefused(scope) && session.needsMint(scope, now));
}

/** `pending` before the first token, `reauthorize` after a refusal, else `ready`. */
export function authPhaseFor(
  session: MediaTokenSession,
  path: string,
  now: number,
): MediaAuthPhase {
  const scope = tokenScopeFor(path);
  if (!scope) return 'reauthorize';
  if (session.tokenFor(scope, now)) return 'ready';
  return session.isRefused(scope) ? 'reauthorize' : 'pending';
}

/** The one shared table for the always-mounted player cards. */
export const mediaTokenSession = new MediaTokenSession();

type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; json?: () => Promise<unknown> }>;

/**
 * `POST /api/files/raw/token` with the bearer in a **header**.
 *
 * `401/403` means "re-authorize" (the token or the login is stale); anything
 * else — including a thrown fetch — is `network`, so the UI never claims an
 * authorization problem it cannot prove.
 */
export async function mintMediaToken(
  fetchImpl: FetchLike,
  baseUrl: string,
  bearer: string,
  path: string,
  now: number,
): Promise<{ grant: MediaGrant } | { failure: MintFailure }> {
  const scope = tokenScopeFor(path);
  if (!scope) return { failure: 'reauthorize' };
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  try {
    const response = await fetchImpl(`${base}${MEDIA_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer ?? ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: scope }),
    });
    if (response.status === 401 || response.status === 403) return { failure: 'reauthorize' };
    if (response.status < 200 || response.status >= 300) return { failure: 'network' };
    const payload = typeof response.json === 'function' ? await response.json() : null;
    const grant = parseMediaGrant(payload, now);
    return grant ? { grant } : { failure: 'network' };
  } catch {
    return { failure: 'network' };
  }
}
