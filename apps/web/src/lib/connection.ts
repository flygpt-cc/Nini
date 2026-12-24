/**
 * Connection persistence + console-side constants.
 *
 * The wire itself lives in `@nini/sdk-ts`; this module only keeps the
 * `localStorage` record used by the connect form and the browser-side guards
 * (a multi-MiB text pane is useless and wastes a relay frame).
 *
 * Contract v1.3: pairing codes are 10 Crockford Base32 chars shown as
 * `XXXXX-XXXXX`; the console normalises what people type/paste and keeps the
 * relay's `client_token` (§22) next to it so a reload can reconnect without
 * burning the code again. The code itself is kept because §17 derives the E2E
 * key from it — a token alone cannot decrypt the channel.
 */

import { NiniClient, normalizePairingCode, type StoreBusyHooks } from '@nini/sdk-ts';

import { t } from './i18n';
import { forgetServerId } from './localServerId';
import { currentWindowMode, storageKeyFor } from './mode';

export { DEFAULT_RELAY_HOST, DEFAULT_RELAY_URL } from './relayDefaults';

export interface DirectConfig {
  mode: 'direct';
  baseUrl: string;
  token: string;
}

export interface RelayConfig {
  mode: 'relay';
  relayUrl: string;
  code: string;
  /** §22 reconnect credential issued by the relay on the first successful route. */
  clientToken?: string;
}

export type ConnectionConfig = DirectConfig | RelayConfig;
export type ConnectionMode = ConnectionConfig['mode'];

/**
 * The stable scope key of a connection: `direct:<baseUrl>` / `relay:<relayUrl>`
 * (trailing slashes trimmed). Used for the session snapshot key and for the
 * per-host cached `server_id` (`./localServerId`) — never includes a token or
 * pairing code.
 */
export function connectionScope(config: ConnectionConfig): string {
  const clean = (value: string): string => value.trim().replace(/\/+$/, '');
  return config.mode === 'direct'
    ? `direct:${clean(config.baseUrl)}`
    : `relay:${clean(config.relayUrl)}`;
}

export const DEFAULT_BASE_URL = 'http://127.0.0.1:4096';
export const RELAY_CODE_LENGTH = 10;

/** The console refuses to render files above this size (relay frames allow 8 MiB). */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Read through `t()` on every call so a language switch applies immediately. */
export function fileTooLargeHint(): string {
  return t('file.tooLargeHint');
}

// Crockford Base32 without the letters that are never emitted (I, L, O, U).
const CROCKFORD10 = /^[0-9A-HJKMNP-TV-Z]{10}$/;
const LEGACY6 = /^[0-9]{6}$/;

/**
 * The host and client windows share one web origin, so a single record would
 * leak the local token into a remote console. `?mode=client` / the Tauri
 * bootstrap selects the client record; browsers keep the legacy key.
 */
function storageKey(): string {
  const key = storageKeyFor(currentWindowMode());
  return key;
}

export interface RelayHooks {
  /** Called once the relay hands back a `client_token` (§22). */
  onClientToken?(token: string): void;
  /** Called when the relay rejects a stored token; the caller must re-pair. */
  onInvalidToken?(): void;
  /** T1147 — shared `store_busy` retry observer hooks. */
  storeBusy?: StoreBusyHooks;
}

/** Canonical form shared with service/relay: uppercase, no dashes, I/L→1, O→0. */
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

export function createClient(config: ConnectionConfig, hooks: RelayHooks = {}): NiniClient {
  return config.mode === 'relay'
    ? NiniClient.relay({
        relayUrl: config.relayUrl,
        code: normalizeRelayCode(config.code),
        clientToken: config.clientToken,
        clientKind: 'web',
        onClientToken: hooks.onClientToken,
        onInvalidToken: hooks.onInvalidToken,
        storeBusy: hooks.storeBusy,
      })
    : NiniClient.direct({
        baseUrl: config.baseUrl,
        token: config.token,
        clientKind: 'web',
        storeBusy: hooks.storeBusy,
      });
}

function readStored(): Record<string, unknown> | null {
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * What the connect form should pre-fill. Unlike `loadConnection` this tolerates
 * an expired pairing code — the relay URL is still worth remembering.
 */
export function loadConnectionForm(): ConnectionConfig | null {
  const parsed = readStored();
  if (!parsed) return null;
  if (parsed.mode === 'relay') {
    if (typeof parsed.relayUrl !== 'string' || !parsed.relayUrl) return null;
    return {
      mode: 'relay',
      relayUrl: parsed.relayUrl,
      code: typeof parsed.code === 'string' ? parsed.code : '',
      clientToken: typeof parsed.clientToken === 'string' ? parsed.clientToken : undefined,
    };
  }
  if (typeof parsed.mode === 'string' && parsed.mode !== 'direct') return null;
  // Legacy (pre-relay) record: `{ baseUrl, token }` with no `mode`.
  if (typeof parsed.baseUrl !== 'string') return null;
  return {
    mode: 'direct',
    baseUrl: parsed.baseUrl,
    token: typeof parsed.token === 'string' ? parsed.token : '',
  };
}

/**
 * What the app may auto-connect with on load. A relay code lives 300s, but a
 * client token lets the next load reconnect; both need the code (§17 key), so a
 * relay record without a valid code still asks the user again.
 */
export function loadConnection(): ConnectionConfig | null {
  const config = loadConnectionForm();
  if (!config) return null;
  if (config.mode === 'relay' && !isRelayCode(config.code)) return null;
  return config;
}

export function saveConnection(config: ConnectionConfig): void {
  try {
    window.localStorage.setItem(storageKey(), JSON.stringify(config));
  } catch {
    /* storage disabled — connection simply won't be remembered */
  }
}

/** Drop only the reconnect credential, keeping relayUrl/code for a retry. */
export function clearClientToken(): void {
  const config = loadConnectionForm();
  if (!config || config.mode !== 'relay') return;
  saveConnection({ mode: 'relay', relayUrl: config.relayUrl, code: config.code });
}

export function clearConnection(): void {
  // Forget the cached local-database identity for *this* connection only: the
  // record is keyed by scope, so another host's cached `server_id` is untouched.
  try {
    const config = loadConnectionForm();
    if (config) forgetServerId(connectionScope(config));
  } catch {
    /* best effort */
  }
  try {
    window.localStorage.removeItem(storageKey());
  } catch {
    /* ignore */
  }
}
