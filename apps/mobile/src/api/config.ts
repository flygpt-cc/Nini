/**
 * Connection config persistence (AsyncStorage).
 *
 * One record keeps whatever the user last connected with, so app restarts can
 * auto-reconnect (WS replays from the stored `since`, see ws.ts).
 *
 * Contract v1.3: the pairing code is 10 Crockford Base32 chars (`XXXXX-XXXXX`,
 * legacy 6 digits still accepted). The relay's `client_token` (§22) is stored
 * next to it so a restart reconnects without asking for the code again — but the
 * code is kept too, because §17 derives the E2E key from it.
 *
 * T971 contract: the client cannot tell whether a stored code was a single-use
 * code the relay already consumed when it minted a now-refused `client_token`
 * (the route frame has no `single_use` bit, `/api/info` has none, and there is
 * no probing endpoint). So after a 4405 we drop the whole connection record
 * instead of persisting a code-only record that a cold start would dial.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { normalizePairingCode } from '@nini/sdk-ts';

import { t } from '../i18n';
import type { ProjectScopeStorage } from '../sessions/projects';

export type ConnectionConfig =
  | { mode: 'direct'; baseUrl: string; token: string }
  | { mode: 'relay'; relayUrl: string; code: string; clientToken?: string }
  /**
   * Scripted in-app walkthrough for App Review (Guideline 2.1). Never persisted:
   * the demo must not come back after a restart — see `isConfig`.
   */
  | { mode: 'demo' };

const STORAGE_KEY = 'nini.connection.v1';
// Crockford Base32 without the letters that are never emitted (I, L, O, U).
const CROCKFORD10 = /^[0-9A-HJKMNP-TV-Z]{10}$/;
const LEGACY6 = /^[0-9]{6}$/;

export function normalizeRelayCode(value: string): string {
  return normalizePairingCode(value);
}

/** Accepts the 10-char Crockford code and the legacy 6-digit v1.2 code. */
export function isRelayCode(value: string): boolean {
  const canonical = normalizeRelayCode(value);
  return CROCKFORD10.test(canonical) || LEGACY6.test(canonical);
}

/** `XXXXX-XXXXX` for display; legacy codes are shown as-is. */
export function formatRelayCode(value: string): string {
  const canonical = normalizeRelayCode(value);
  return CROCKFORD10.test(canonical) ? `${canonical.slice(0, 5)}-${canonical.slice(5)}` : canonical;
}

function isConfig(value: unknown): value is ConnectionConfig {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  // Deliberately reject `demo`: a stored demo record would reopen the walkthrough
  // on every launch and hide the connect screen.
  if (record.mode === 'direct') {
    return typeof record.baseUrl === 'string' && typeof record.token === 'string';
  }
  if (record.mode === 'relay') {
    return typeof record.relayUrl === 'string' && typeof record.code === 'string';
  }
  return false;
}

export async function loadConnection(): Promise<ConnectionConfig | null> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isConfig(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveConnection(config: ConnectionConfig): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Persistence is best-effort; the session still works in memory.
  }
}

/**
 * Drop the reconnect credential (machine restarted / token expired).
 *
 * T971: drop the **whole record**, including `code`. A code-only record left
 * behind by a refused token would make the next cold start dial a code the
 * client cannot prove is live (a single-use code was already spent when the
 * relay minted that token → 4404). With the record gone, a cold start lands on
 * the connect screen and the revoked address-book row offers a new code.
 * In-memory sync happens in StoreProvider's `onInvalidToken` via
 * `planAfterInvalidToken` (never `setConfig(null)` — the nav effect).
 */
export async function clearClientToken(): Promise<void> {
  await clearConnection();
}

export async function clearConnection(): Promise<void> {
  try {
    await AsyncStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * The project picker's persistence, handed to `sessions/projects.ts` (which
 * owns the key and the JSON shape so it can be tested without AsyncStorage).
 * Best-effort like the connection record: a storage failure only means the
 * pick does not survive a restart.
 */
export const projectScopeStorage: ProjectScopeStorage = {
  async getItem(key) {
    try {
      return await AsyncStorage.getItem(key);
    } catch {
      return null;
    }
  },
  async setItem(key, value) {
    try {
      await AsyncStorage.setItem(key, value);
    } catch {
      // ignore
    }
  },
  /**
   * T756: the one-shot legacy migration deletes `nini.projects.v1` here. A
   * failure is swallowed — the migrated value is already written, so the only
   * consequence is that the next launch retries the delete.
   */
  async removeItem(key) {
    try {
      await AsyncStorage.removeItem(key);
    } catch {
      // ignore
    }
  },
};

/** Human readable summary for the connection header. */
export function describeConfig(config: ConnectionConfig): string {
  if (config.mode === 'demo') return t('mobile.config.demo');
  if (config.mode === 'direct') return config.baseUrl;
  return t('mobile.config.relayCode', {
    relayUrl: config.relayUrl,
    code: formatRelayCode(config.code),
  });
}
